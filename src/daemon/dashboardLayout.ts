import { z } from 'zod';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { closeBounds, measured, usableBounds, usableWindowSize } from './windowPlacement.js';
import { readHomeRecord, type VerifiedHome } from './paths.js';

export const DASHBOARD_LAYOUT_FILE = 'dashboard-layout.json';
export const PREPARE_RESTART_MS = 2 * 60 * 60_000;
const MAX_LAYOUT_BYTES = 8_000_000;
export const windowIdSchema = z.string().max(100).regex(/^[a-z0-9]+-[a-z0-9]+(?:-[1-9][0-9]*)?$/);
const sessionIdSchema = z.string().regex(/^s[0-9]+$/).max(100);
const instanceSchema = z.uuid();
const coordinate = z.number().int().min(-1_000_000).max(1_000_000);
export const boundsSchema = z.object({
  x: coordinate, y: coordinate, width: coordinate.positive(), height: coordinate.positive(),
}).strict();
export type WindowBounds = z.infer<typeof boundsSchema>;
const displaySchema = z.object({
  label: z.string().max(200).optional(), left: coordinate.optional(), top: coordinate.optional(),
  width: coordinate.positive(), height: coordinate.positive(),
  availLeft: coordinate.optional(), availTop: coordinate.optional(), availWidth: coordinate.positive(), availHeight: coordinate.positive(),
  isPrimary: z.boolean().optional(), isInternal: z.boolean().optional(), devicePixelRatio: z.number().positive().max(100).optional(),
}).strict();
export const placementSchema = z.object({
  position: z.object({ x: coordinate, y: coordinate }).strict().nullable(),
  display: displaySchema.nullable(),
  size: z.object({ width: coordinate.positive(), height: coordinate.positive() }).strict().optional(),
  state: z.enum(['normal', 'maximised', 'unknown']).optional(),
  normalBounds: boundsSchema.optional(),
}).strict();
export type DashboardPlacement = z.infer<typeof placementSchema>;
export type PlacementCheck = {
  frame: WindowBounds;
  normalBounds: WindowBounds;
  area: WindowBounds;
  filled?: boolean;
  keepTarget?: boolean;
};

const predecessorSchema = z.object({
  previousSessionId: sessionIdSchema,
  fromInstanceId: instanceSchema,
  name: z.string().max(100).nullable(), label: z.string().max(4096),
  profile: z.string().max(100).nullable(), agent: z.string().max(100).nullable(),
  folder: z.string().max(32768).nullable(), resumeId: z.string().max(128).nullable(), wasLive: z.boolean(),
  labelExplicit: z.boolean().optional(), labelGenerated: z.boolean().optional(), dismissed: z.literal(true).optional(),
}).strict();
export type DashboardPredecessor = z.infer<typeof predecessorSchema>;
type Entry = { sessionId: string; filledFrom?: string } | DashboardPredecessor | { reservedId: string };

function slotKey(slot: { previousSessionId: string; fromInstanceId: string }): string {
  return `${slot.fromInstanceId}/${slot.previousSessionId}`;
}

function publicEntry(entry: Exclude<Entry, { reservedId: string }>) {
  return 'sessionId' in entry ? { sessionId: entry.sessionId } : {
    previousSessionId: entry.previousSessionId, fromInstanceId: entry.fromInstanceId,
    name: entry.name, label: entry.label, profile: entry.profile, wasLive: entry.wasLive,
  };
}
type WindowState = 'opening' | 'open' | 'disconnected';
interface LayoutWindow {
  id: string;
  state: WindowState;
  entries: Entry[];
  placement: DashboardPlacement | null;
  placementObservedAt?: string;
  placementResult?: string;
  /** Keep the fitted target while the page reports the same checked frame. */
  restored?: PlacementCheck & { reportedState: DashboardPlacement['state']; display: DashboardPlacement['display'] };
  /** Keep the intended display and state until a visible page confirms a fallback. */
  fallbackTarget?: { placement: DashboardPlacement; placementObservedAt?: string };
  focused: number;
}

// Screen and ScreenDetailed can round a logical edge or extent differently.
// Compare with the checked reading so successive one-pixel steps cannot add up.
function sameDisplay(checked: DashboardPlacement['display'], current: DashboardPlacement['display']): boolean {
  if (!checked || !current) return checked === current;
  for (const key of ['left', 'top', 'width', 'height', 'availLeft', 'availTop', 'availWidth', 'availHeight'] as const) {
    const before = checked[key], after = current[key];
    if (before !== undefined && after !== undefined && Math.abs(before - after) > 1) return false;
  }
  return true;
}

function placementForSave(window: LayoutWindow): DashboardPlacement | null {
  const { placement, restored } = window;
  if (!placement || !restored) return placement;
  const { frame, area } = restored;
  // Keep the coordinate system used for fitting too. A rounded work area
  // would scale the same target again at every restart.
  return { ...placement, position: { x: frame.x, y: frame.y }, size: { width: frame.width, height: frame.height },
    display: placement.display && { ...placement.display, availLeft: area.x, availTop: area.y,
      availWidth: area.width, availHeight: area.height } };
}

// A damaged optional rectangle must not cost a maximised window its display.
const savedPlacement = process.platform === 'win32'
  ? placementSchema.extend({ normalBounds: boundsSchema.optional().catch(undefined) }) : placementSchema;
const savedSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]), outgoingInstanceId: instanceSchema, savedAt: z.iso.datetime(), restorePending: z.boolean(),
  newSessionsWindow: windowIdSchema.nullable(),
  windows: z.array(z.object({ id: windowIdSchema, entries: z.array(predecessorSchema),
    placement: savedPlacement.nullable().catch(null), placementObservedAt: z.iso.datetime().optional().catch(undefined) }).strict()).max(256),
  parked: z.array(predecessorSchema),
}).strict().superRefine((value, context) => {
  const ids = value.windows.map(window => window.id);
  const entries = [...value.windows.flatMap(window => window.entries), ...value.parked];
  const slots = entries.map(entry => `${entry.fromInstanceId}/${entry.previousSessionId}`);
  if (new Set(ids).size !== ids.length || new Set(slots).size !== slots.length ||
      (ids.length === 0 ? value.newSessionsWindow !== null : !ids.includes(value.newSessionsWindow ?? ''))) {
    context.addIssue({ code: 'custom', message: 'Duplicate windows or sessions, or invalid designation.' });
  }
});
export type SavedDashboardLayout = z.infer<typeof savedSchema>;

type Place = DashboardPredecessor;

function compatible(a: string | null, b: string | null): boolean {
  return a === null || b === null || a === b;
}

function sameScope(a: Place, b: Place): boolean {
  return a.profile === b.profile && a.agent === b.agent && a.folder === b.folder;
}

// The 0.5.25 matcher chooses the resume path before testing compatibility.
// A refusal or tie must leave every live place available for later launches.
function matchLive(places: Place[], start: Place): Place | undefined {
  const live = places.filter(place => place.wasLive);
  const resumed = live.filter(place => start.resumeId !== null && place.agent === start.agent && place.resumeId === start.resumeId);
  const matches = resumed.length
    ? resumed.filter(p => compatible(p.profile, start.profile) && compatible(p.folder, start.folder) && compatible(p.name, start.name))
    : live.filter(p => start.name !== null && p.name === start.name && sameScope(p, start) && compatible(p.resumeId, start.resumeId));
  return matches.length === 1 ? matches[0] : undefined;
}

function generatedLabel(place: Place): boolean {
  // Old profile records did not distinguish a generated suffix from a chosen one after exit.
  return place.labelGenerated ?? (place.name === null && place.profile !== null && /-(?:[2-9]|[1-9][0-9]{1,3})$/.test(place.label));
}

function scopeKey(place: Place): string {
  return JSON.stringify([place.fromInstanceId, place.profile, place.agent, place.folder]);
}

function legacyChosenLabel(place: Place): boolean {
  return place.labelExplicit === undefined && place.label !== place.profile && place.label !== place.agent &&
    !generatedLabel(place);
}

function cleanNormalBounds(placement: DashboardPlacement): DashboardPlacement {
  if (!('normalBounds' in placement)) return placement;
  if (placement.normalBounds && usableWindowSize(placement.normalBounds)) return placement;
  const clean = { ...placement };
  delete clean.normalBounds;
  return clean;
}

function cleanSavedLayout(saved: SavedDashboardLayout): SavedDashboardLayout {
  const groups = new Map<string, Place[]>();
  for (const place of [...saved.windows.flatMap(w => w.entries), ...saved.parked]) {
    if (place.wasLive || (place.name === null && place.resumeId === null)) continue;
    const key = JSON.stringify([place.profile, place.agent, place.folder, place.name, place.resumeId,
      place.name === null ? place.label : null]);
    const group = groups.get(key) ?? [];
    group.push(place);
    groups.set(key, group);
  }
  const copies = new Set<Place>();
  for (const group of groups.values()) {
    // Only the outgoing generation is known to be newer. Two places in one generation are distinct.
    if (group.length < 2 || new Set(group.map(p => p.fromInstanceId)).size !== group.length) continue;
    const newest = group.find(p => p.fromInstanceId === saved.outgoingInstanceId);
    if (newest) for (const place of group) if (place !== newest) copies.add(place);
  }
  for (const window of saved.windows) {
    if (window.placement) {
      const placement = cleanNormalBounds(window.placement);
      const bounds = measured(placement);
      if (bounds && !usableBounds(placement, bounds)) {
        placement.position = null;
        delete placement.size;
      }
      window.placement = placement;
    }
    window.entries = window.entries.filter(p => !copies.has(p));
  }
  saved.parked = saved.parked.filter(p => !copies.has(p));
  return saved;
}

export function publicSavedDashboardLayout(saved: SavedDashboardLayout) {
  return { ...saved, windows: saved.windows.map(window => ({ ...window, entries: window.entries.map(publicEntry) })),
    parked: saved.parked.map(publicEntry) };
}
export function parseDashboardLayout(text: string): SavedDashboardLayout {
  if (Buffer.byteLength(text) > MAX_LAYOUT_BYTES) throw new Error('Dashboard layout record is too large.');
  const saved = savedSchema.parse(JSON.parse(text));
  if (saved.version === 1) {
    // Legacy records have position and display only. Never infer a saved size.
    for (const window of saved.windows) if (window.placement) {
      const { position, display } = window.placement;
      window.placement = { position, display };
    }
  }
  return cleanSavedLayout(saved);
}

export function readSavedDashboardLayout(home: VerifiedHome): SavedDashboardLayout {
  const file = join(home.verifiedHome(), DASHBOARD_LAYOUT_FILE);
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(MAX_LAYOUT_BYTES)) throw new Error('Invalid private dashboard layout record.');
  const text = readHomeRecord(home, DASHBOARD_LAYOUT_FILE);
  const current = lstatSync(file, { bigint: true });
  if (!current.isFile() || current.nlink !== 1n || current.dev !== stat.dev || current.ino !== stat.ino) throw new Error('Dashboard layout record changed during reading.');
  return parseDashboardLayout(text);
}

const changeFields = {
  daemonInstanceId: instanceSchema,
  expectedRevision: z.number().int().nonnegative().safe(),
  operationId: instanceSchema,
};
const windowFields = { ...changeFields, window: windowIdSchema };
export const dashboardChangeSchema = z.discriminatedUnion('op', [
  z.object({ ...changeFields, op: z.literal('open') }).strict(),
  z.object({ ...windowFields, op: z.literal('close') }).strict(),
  z.object({ ...windowFields, op: z.literal('designate') }).strict(),
  z.object({ ...windowFields, op: z.literal('add'), session: sessionIdSchema, before: sessionIdSchema.optional(),
    fromWindow: windowIdSchema.optional(), replacePreviousSessionId: sessionIdSchema.optional(), previousInstanceId: instanceSchema.optional() }).strict(),
  z.object({ ...windowFields, op: z.literal('remove'), session: sessionIdSchema }).strict(),
  z.object({ ...windowFields, op: z.literal('reorder'), session: sessionIdSchema, before: sessionIdSchema.optional() }).strict(),
]);
export type DashboardChange = z.infer<typeof dashboardChangeSchema>;

function publicEntries(entries: Entry[]) {
  return entries.flatMap(entry => 'reservedId' in entry ? [] : [publicEntry(entry)]);
}

function currentIds(entries: Entry[]): string[] {
  return entries.flatMap(entry => 'sessionId' in entry ? [entry.sessionId] : []);
}

/** The ordered layout is independent of the lifetime of document sockets. */
export class DashboardLayout {
  readonly windows = new Map<string, LayoutWindow>();
  private parked: Entry[] = [];
  private readonly dismissedEnded = new Set<string>();
  // In exit order, including panes still in their ordinary reading grace.
  private readonly retained = new Map<string, Place>();
  private preparedUntil = 0;

  forgetExit(id: string): void {
    if (this.retained.delete(id)) this.pruneReservations();
  }

  get preparation() {
    return this.preparedUntil ? { until: new Date(this.preparedUntil).toISOString(), count: this.retained.size } : null;
  }

  prepareRestart(now: number): void {
    this.expirePreparation(now);
    this.preparedUntil = now + PREPARE_RESTART_MS;
  }

  expirePreparation(now: number): boolean {
    if (!this.preparedUntil || now < this.preparedUntil) return false;
    this.cancelPreparation();
    return true;
  }

  cancelPreparation(): void {
    this.preparedUntil = 0;
    this.retained.clear();
    this.pruneReservations();
  }

  private pruneReservations(): void {
    for (const list of this.lists()) {
      for (let i = list.length - 1; i >= 0; --i) {
        const entry = list[i]!;
        if ('reservedId' in entry && !this.retained.has(entry.reservedId)) list.splice(i, 1);
      }
    }
  }

  /** Capture before mailbox retirement. No session, credentials or terminal are retained. */
  retainExit(place: Place): string | undefined {
    if (!this.preparedUntil || place.wasLive || this.dismissedEnded.has(place.previousSessionId)) return;
    this.retained.set(place.previousSessionId, place);
    if (this.retained.size <= 200) return;
    const oldest = this.retained.keys().next().value!;
    this.retained.delete(oldest);
    this.pruneReservations();
    return oldest;
  }
  designated: string | null = null;
  revision = 0;
  readonly warnings: string[] = [];
  private newestInstanceId: string | undefined;
  private readonly uniqueScopes = new Set<string>();

  constructor(readonly instanceId: string) {}

  private changed(): void { this.revision++; }

  personChanged(): void { this.changed(); }

  private matchesLabel(place: Place, start: Place): boolean {
    if (place.label !== start.label || !place.label.trim() || generatedLabel(place) || generatedLabel(start) ||
        !sameScope(place, start) || !compatible(place.name, start.name) || !compatible(place.resumeId, start.resumeId)) return false;
    if (legacyChosenLabel(place) || (place.labelExplicit && start.labelExplicit)) return true;
    // Profiles may configure a default different from the profile name.
    return place.profile !== null && (place.labelExplicit === false || start.labelExplicit === false ||
      place.label === place.profile) && this.uniqueScopes.has(scopeKey(place));
  }

  private hidesOpenPlace(place: Place, open: Place): boolean {
    if (sameScope(place, open) && place.name !== null && place.name === open.name &&
        compatible(place.resumeId, open.resumeId)) return true;
    if (place.agent !== open.agent || place.folder !== open.folder || place.label !== open.label ||
        !place.label.trim() || !compatible(place.name, open.name)) return false;
    if (place.resumeId !== null && place.resumeId === open.resumeId) return true;
    if (place.resumeId === open.resumeId && place.labelExplicit && !generatedLabel(place) && !generatedLabel(open)) {
      return sameScope(place, open);
    }
    if (place.resumeId !== open.resumeId && (place.labelExplicit || open.labelExplicit)) return false;
    return this.matchesLabel(place, open);
  }

  private hiddenPlaces(identityOf?: (id: string) => Place | undefined): Set<Place> {
    const hidden = new Set<Place>();
    if (!identityOf) return hidden;
    const places = this.places();
    for (const entry of this.lists().flat()) {
      if (!('sessionId' in entry)) continue;
      const open = identityOf(entry.sessionId);
      if (!open?.wasLive) continue;
      const matches = new Map<string, Place | null>();
      for (const place of places) {
        const generation = place.fromInstanceId;
        if (generation === entry.filledFrom || !this.hidesOpenPlace(place, open)) continue;
        matches.set(generation, matches.has(generation) ? null : place);
      }
      for (const place of matches.values()) if (place) hidden.add(place);
    }
    return hidden;
  }

  private visible(window: LayoutWindow, hidden: Set<Place>): Place[] {
    return window.entries.filter((entry): entry is Place => 'previousSessionId' in entry && !entry.dismissed && !hidden.has(entry));
  }

  read(identityOf?: (id: string) => Place | undefined, includeKeys = false) {
    const hidden = this.hiddenPlaces(identityOf);
    return { version: 1, daemonInstanceId: this.instanceId, revision: this.revision, newSessionsWindow: this.designated,
      windows: [...this.windows.values()].map(window => {
        const visible = this.visible(window, hidden);
        return { id: window.id, state: window.state, entries: publicEntries(window.entries),
          sessions: currentIds(window.entries), placement: window.placement, placementObservedAt: window.placementObservedAt,
          ...(window.placementResult ? { placementResult: window.placementResult } : {}),
          awaitingRelaunch: visible.map(p => p.name || p.label || p.previousSessionId),
          ...(includeKeys ? { awaitingRelaunchKeys: visible.map(slotKey) } : {}) };
      }), parked: publicEntries(this.parked), restoreWarnings: [...this.warnings] };
  }

  entries(id: string): string[] { return currentIds(this.windows.get(id)?.entries ?? []); }

  reserve(id: string): void {
    if (this.windows.has(id)) return;
    this.windows.set(id, { id, state: 'opening', entries: [], placement: null, focused: 0 });
    if (this.designated === null) this.designated = id;
    this.changed();
  }

  register(id: string, focused: number): void {
    this.reserve(id);
    const window = this.windows.get(id)!;
    window.state = 'open';
    window.focused = Math.max(window.focused, focused);
    for (const disconnected of this.windows.values()) {
      if (disconnected.state === 'disconnected') this.handoffDisconnected(disconnected);
    }
    if (this.designated === id && this.parked.length) {
      window.entries.push(...this.parked);
      this.parked = [];
    }
    this.changed();
  }

  focus(id: string, focused: number): void {
    const window = this.windows.get(id);
    if (window) window.focused = Math.max(window.focused, focused);
  }

  disconnect(id: string): void {
    const window = this.windows.get(id);
    if (window) {
      window.state = 'disconnected';
      this.handoffDisconnected(window);
      this.changed();
    }
  }

  /** Retain a reconnecting window's identity, while live survivors take its panes at once. */
  private handoffDisconnected(window: LayoutWindow): void {
    const open = [...this.windows.values()].filter(item => item.state === 'open');
    if (!open.length) return;
    const receiver = open.find(item => item.id === this.designated) ?? open.sort((a, b) => b.focused - a.focused)[0]!;
    if (this.designated === window.id) this.designated = receiver.id;
    receiver.entries.push(...window.entries);
    window.entries = [];
  }

  reopen(id: string): void {
    const window = this.windows.get(id);
    if (window) { window.state = 'opening'; this.changed(); }
  }

  close(id: string): void {
    const window = this.windows.get(id);
    if (!window) return;
    this.windows.delete(id);
    if (this.designated === id) {
      const remaining = [...this.windows.values()];
      const open = remaining.filter(item => item.state === 'open');
      this.designated = (open.length ? open : remaining).sort((a, b) => b.focused - a.focused)[0]?.id ?? null;
    }
    const receiverWindow = this.designated === null ? undefined : this.windows.get(this.designated);
    const receiver = receiverWindow?.entries ?? this.parked;
    receiver.push(...window.entries);
    if (this.designated !== null && this.windows.get(this.designated)?.state === 'open' && this.parked.length) {
      receiver.push(...this.parked);
      this.parked = [];
    }
    this.changed();
  }

  designate(id: string): boolean {
    if (!this.windows.has(id)) return false;
    if (this.designated !== id) { this.designated = id; this.changed(); }
    return true;
  }

  observe(id: string, placement: DashboardPlacement, now: number, check?: PlacementCheck): boolean {
    const window = this.windows.get(id);
    if (!window) return false;
    // The reported state can lag behind minimisation. Keep the whole last
    // observation, including its timestamp and any verified restore target.
    const bounds = measured(placement);
    if (bounds && !usableBounds(placement, bounds)) return false;
    // Allow a first legacy position, but never replace a better reading with
    // a partial frame or advance its timestamp. Zero is a valid screen origin.
    const prior = window.placement;
    // A filled window can report normal throughout, even though we save it as maximised.
    const reportedState = placement.state;
    if (check?.filled) placement = { ...placement, state: 'maximised' };
    if ((prior?.position && !placement.position) || (prior?.size && !placement.size) ||
        (prior?.display && !placement.display) ||
        (prior?.display?.availLeft !== undefined && placement.display?.availLeft === undefined) ||
        (prior?.display?.availTop !== undefined && placement.display?.availTop === undefined) ||
        (prior?.state && prior.state !== 'unknown' && (!placement.state || placement.state === 'unknown'))) return false;
    // Report a checked browser fit now, but a covered page cannot confirm
    // that a different display or a lost maximisation should become permanent.
    window.fallbackTarget = prior && check?.keepTarget
      ? { placement: prior, placementObservedAt: window.placementObservedAt } : undefined;
    if (check) {
      window.restored = { ...check, reportedState, display: placement.display && { ...placement.display } };
    } else if (window.restored) {
      // Even a one-pixel move or resize by the person replaces the target.
      const previous = prior && measured(prior);
      const { display } = window.restored;
      if (!previous || !bounds || !closeBounds(bounds, previous, 0) ||
          reportedState !== window.restored.reportedState || !sameDisplay(display, placement.display)) {
        window.restored = undefined;
      } else if (display && placement.display) {
        // Screen details permission can supply the full origin after the check.
        display.left ??= placement.display.left;
        display.top ??= placement.display.top;
      }
    }
    if (window.restored?.filled) placement = { ...placement, state: 'maximised' };
    // A reload while maximised must retain the last normal rectangle.
    const normalBounds = window.restored?.normalBounds ??
      (placement.state === 'normal' && bounds ? bounds : prior?.normalBounds);
    if (normalBounds) placement = { ...placement, normalBounds };
    placement = cleanNormalBounds(placement);
    const changed = JSON.stringify(window.placement) !== JSON.stringify(placement);
    window.placement = placement;
    window.placementObservedAt = new Date(now).toISOString();
    return changed;
  }

  private lists(): Entry[][] { return [...this.windows.values()].map(window => window.entries).concat([this.parked]); }

  /** Move a session to a window, retaining all outstanding predecessor slots. */
  move(session: string, target: string, before?: string, source?: string, strict = true): boolean {
    const destination = this.windows.get(target)?.entries;
    const from = source === undefined ? this.lists().find(list => currentIds(list).includes(session)) : this.windows.get(source)?.entries;
    const index = from?.findIndex(entry => 'sessionId' in entry && entry.sessionId === session) ?? -1;
    if (!destination || !from || index < 0) return false;
    if (before === session) return from === destination;
    const anchor = before === undefined ? undefined : destination.find(entry => 'sessionId' in entry && entry.sessionId === before);
    if (before !== undefined && !anchor && strict) return false;
    const [entry] = from.splice(index, 1);
    destination.splice(anchor ? destination.indexOf(anchor) : destination.length, 0, entry!);
    this.changed();
    return true;
  }

  syncSessions(ids: string[]): void {
    const current = new Set(ids);
    for (const id of this.dismissedEnded) if (!current.has(id)) this.dismissedEnded.delete(id);
    for (const list of this.lists()) {
      for (let index = list.length - 1; index >= 0; index--) {
        const entry = list[index]!;
        if ('sessionId' in entry && !current.has(entry.sessionId)) {
          if (this.retained.has(entry.sessionId)) list[index] = { reservedId: entry.sessionId };
          else list.splice(index, 1);
          this.changed();
        }
      }
    }
    const placed = new Set(this.lists().flatMap(currentIds));
    for (const id of ids) if (!placed.has(id) && !this.dismissedEnded.has(id)) this.add(id);
  }

  /** Dismiss applies only to an ended pane, whose retained terminal remains listable. */
  dismissEnded(session: string): boolean {
    const source = this.lists().find(list => currentIds(list).includes(session));
    if (!source) return false;
    source.splice(source.findIndex(entry => 'sessionId' in entry && entry.sessionId === session), 1);
    this.retained.delete(session);
    this.dismissedEnded.add(session);
    this.changed();
    return true;
  }

  add(sessionId: string, window?: string): void {
    const id = window ?? this.designated;
    const entries = id === null ? this.parked : this.windows.get(id)?.entries ?? this.parked;
    entries.push({ sessionId });
    this.changed();
  }

  private places(): Place[] {
    return this.lists().flat().filter((entry): entry is Place => 'previousSessionId' in entry);
  }

  private findPlace(start: Place, explicit?: { id: string; instance: string }): Place | undefined {
    const places = this.places();
    if (explicit) return places.find(p => p.previousSessionId === explicit.id && p.fromInstanceId === explicit.instance);
    const live = matchLive(places, start);
    if (live) return live;

    const ended = places.filter(place => !place.wasLive);
    // Older instance IDs give no ordering, so search those generations together.
    const outgoing = ended.filter(p => p.fromInstanceId === this.newestInstanceId);
    const older = ended.filter(p => p.fromInstanceId !== this.newestInstanceId);
    for (const pool of [outgoing, older]) {
      let candidates = pool.filter(p => start.resumeId !== null && p.resumeId === start.resumeId && p.agent === start.agent &&
        compatible(p.profile, start.profile) && compatible(p.folder, start.folder) && compatible(p.name, start.name));
      if (candidates.length === 1) return candidates[0];
      if (start.name !== null) {
        const named = candidates.length ? candidates.filter(p => p.name === start.name) :
          pool.filter(p => p.name === start.name && sameScope(p, start) && compatible(p.resumeId, start.resumeId));
        if (named.length) candidates = named;
      }
      if (candidates.length === 1) return candidates[0];
      const labelled = (candidates.length ? candidates : pool).filter(p => this.matchesLabel(p, start));
      if (labelled.length === 1) return labelled[0];
      if (candidates.length || labelled.length) return undefined;
    }
    return undefined;
  }

  match(sessionId: string, identity: Place, explicit?: { id: string; instance: string }): Place | undefined {
    const place = this.findPlace(identity, explicit);
    if (!place) return undefined;
    const list = this.lists().find(entries => entries.includes(place))!;
    list[list.indexOf(place)] = { sessionId, filledFrom: place.fromInstanceId };
    this.changed();
    return place;
  }

  dismissRecovery(windowId: string, keys: readonly string[], identityOf?: (id: string) => Place | undefined): number {
    const window = this.windows.get(windowId);
    if (!window) return 0;
    const shown = this.visible(window, this.hiddenPlaces(identityOf)).filter(p => keys.includes(slotKey(p)));
    for (const place of shown) window.entries[window.entries.indexOf(place)] = { ...place, dismissed: true };
    if (shown.length) this.changed();
    return shown.length;
  }

  replaceSlot(session: string, window: string, previous: string, instance: string): boolean {
    const destination = this.windows.get(window)?.entries;
    const slot = destination?.find((entry): entry is DashboardPredecessor =>
      'previousSessionId' in entry && entry.previousSessionId === previous && entry.fromInstanceId === instance);
    const source = this.lists().find(list => currentIds(list).includes(session));
    if (!destination || !slot || !source) return false;
    source.splice(source.findIndex(entry => 'sessionId' in entry && entry.sessionId === session), 1);
    destination[destination.indexOf(slot)] = { sessionId: session, filledFrom: slot.fromInstanceId };
    this.changed();
    return true;
  }

  save(reopen: boolean, metadata: (session: string) => DashboardPredecessor | undefined, now: number): SavedDashboardLayout {
    const convert = (entries: Entry[]) => entries.flatMap(entry => {
      const slot = 'reservedId' in entry ? this.retained.get(entry.reservedId)
        : 'sessionId' in entry ? this.retained.get(entry.sessionId) ?? metadata(entry.sessionId) : entry;
      return slot ? [slot] : [];
    });
    const record: SavedDashboardLayout = { version: 2, outgoingInstanceId: this.instanceId, savedAt: new Date(now).toISOString(), restorePending: reopen,
      newSessionsWindow: this.designated, windows: [...this.windows.values()].map(window => ({
        id: window.id, entries: convert(window.entries),
        ...(window.fallbackTarget ?? { placement: placementForSave(window), placementObservedAt: window.placementObservedAt }),
      })), parked: convert(this.parked) };
    if (Buffer.byteLength(JSON.stringify(record)) > MAX_LAYOUT_BYTES) throw new Error('Dashboard layout record is too large.');
    return record;
  }

  restore(saved: SavedDashboardLayout): void {
    for (const window of saved.windows) {
      this.windows.set(window.id, {
        id: window.id, state: 'opening', entries: [...window.entries], placement: window.placement,
        ...(window.placementObservedAt === undefined ? {} : { placementObservedAt: window.placementObservedAt }),
        focused: 0,
      });
    }
    this.parked = [...saved.parked];
    // Filling one place must not make another place's default label unique.
    const seen = new Set<string>();
    for (const place of this.places()) {
      const key = scopeKey(place);
      if (seen.has(key)) this.uniqueScopes.delete(key);
      else this.uniqueScopes.add(key);
      seen.add(key);
    }
    this.designated = saved.newSessionsWindow;
    this.newestInstanceId = saved.outgoingInstanceId;
    this.changed();
  }
}
