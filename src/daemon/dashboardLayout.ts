import { z } from 'zod';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { readHomeRecord, type VerifiedHome } from './paths.js';

export const DASHBOARD_LAYOUT_FILE = 'dashboard-layout.json';
const MAX_LAYOUT_BYTES = 8_000_000;
export const windowIdSchema = z.string().max(100).regex(/^[a-z0-9]+-[a-z0-9]+(?:-[1-9][0-9]*)?$/);
const sessionIdSchema = z.string().regex(/^s[0-9]+$/).max(100);
const instanceSchema = z.uuid();
const coordinate = z.number().int().safe();
const displaySchema = z.object({
  label: z.string().max(200).optional(), left: coordinate.optional(), top: coordinate.optional(),
  width: coordinate.positive(), height: coordinate.positive(),
  availLeft: coordinate.optional(), availTop: coordinate.optional(), availWidth: coordinate.positive(), availHeight: coordinate.positive(),
  isPrimary: z.boolean().optional(), isInternal: z.boolean().optional(), devicePixelRatio: z.number().positive().max(100).optional(),
}).strict();
export const placementSchema = z.object({
  position: z.object({ x: coordinate, y: coordinate }).strict().nullable(),
  display: displaySchema.nullable(),
}).strict();
export type DashboardPlacement = z.infer<typeof placementSchema>;

const predecessorSchema = z.object({
  previousSessionId: sessionIdSchema,
  fromInstanceId: instanceSchema,
  name: z.string().max(100).nullable(), label: z.string().max(4096),
  profile: z.string().max(100).nullable(), agent: z.string().max(100).nullable(),
  folder: z.string().max(32768).nullable(), resumeId: z.string().max(128).nullable(), wasLive: z.boolean(),
}).strict();
export type DashboardPredecessor = z.infer<typeof predecessorSchema>;
type Entry = { sessionId: string } | DashboardPredecessor;

function publicEntry(entry: Entry) {
  return 'sessionId' in entry ? entry : {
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
  focused: number;
}

const savedSchema = z.object({
  version: z.literal(1), outgoingInstanceId: instanceSchema, savedAt: z.iso.datetime(), restorePending: z.boolean(),
  newSessionsWindow: windowIdSchema.nullable(),
  windows: z.array(z.object({ id: windowIdSchema, entries: z.array(predecessorSchema),
    placement: placementSchema.nullable().catch(null), placementObservedAt: z.iso.datetime().optional() }).strict()).max(256),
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

export function publicSavedDashboardLayout(saved: SavedDashboardLayout) {
  return { ...saved, windows: saved.windows.map(window => ({ ...window, entries: window.entries.map(publicEntry) })),
    parked: saved.parked.map(publicEntry) };
}
export function parseDashboardLayout(text: string): SavedDashboardLayout {
  if (Buffer.byteLength(text) > MAX_LAYOUT_BYTES) throw new Error('Dashboard layout record is too large.');
  return savedSchema.parse(JSON.parse(text));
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

function currentIds(entries: Entry[]): string[] {
  return entries.flatMap(entry => 'sessionId' in entry ? [entry.sessionId] : []);
}

/** The ordered layout is independent of the lifetime of document sockets. */
export class DashboardLayout {
  readonly windows = new Map<string, LayoutWindow>();
  private parked: Entry[] = [];
  private readonly dismissedEnded = new Set<string>();
  designated: string | null = null;
  revision = 0;
  readonly warnings: string[] = [];

  constructor(readonly instanceId: string) {}

  private changed(): void { this.revision++; }

  personChanged(): void { this.changed(); }

  read() {
    return { version: 1, daemonInstanceId: this.instanceId, revision: this.revision, newSessionsWindow: this.designated,
      windows: [...this.windows.values()].map(window => ({ id: window.id, state: window.state,
        entries: window.entries.map(publicEntry), sessions: currentIds(window.entries), placement: window.placement,
        placementObservedAt: window.placementObservedAt })),
      parked: this.parked.map(publicEntry), restoreWarnings: [...this.warnings] };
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
    const receiver = this.designated === null ? this.parked : this.windows.get(this.designated)!.entries;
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

  observe(id: string, placement: DashboardPlacement, now: number): boolean {
    const window = this.windows.get(id);
    if (!window) return false;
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
        if ('sessionId' in entry && !current.has(entry.sessionId)) { list.splice(index, 1); this.changed(); }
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

  private slots(): { list: Entry[]; slot: DashboardPredecessor }[] {
    return this.lists().flatMap(list => list.flatMap(slot => 'sessionId' in slot ? [] : [{ list, slot }]));
  }

  match(sessionId: string, identity: DashboardPredecessor, explicit?: { id: string; instance: string }): DashboardPredecessor | undefined {
    const slots = this.slots().filter(({ slot }) => slot.wasLive);
    let matches = explicit ? slots.filter(({ slot }) => slot.previousSessionId === explicit.id && slot.fromInstanceId === explicit.instance) :
      slots.filter(({ slot }) => identity.resumeId !== null && slot.resumeId === identity.resumeId && slot.agent === identity.agent);
    const resumeMatch = matches.length > 0;
    if (!explicit && resumeMatch) matches = matches.filter(({ slot }) =>
      (['profile', 'folder', 'name'] as const).every(field =>
        slot[field] === null || identity[field] === null || slot[field] === identity[field]));
    if (!explicit && !resumeMatch) matches = slots.filter(({ slot }) => identity.name !== null && slot.name === identity.name &&
      slot.profile === identity.profile && slot.agent === identity.agent && slot.folder === identity.folder &&
      !(slot.resumeId !== null && identity.resumeId !== null && slot.resumeId !== identity.resumeId));
    if (matches.length !== 1) return undefined;
    const { list, slot } = matches[0]!;
    list[list.indexOf(slot)] = { sessionId };
    this.changed();
    return slot;
  }

  replaceSlot(session: string, window: string, previous: string, instance: string): boolean {
    const destination = this.windows.get(window)?.entries;
    const slot = destination?.find(entry => 'previousSessionId' in entry && entry.previousSessionId === previous && entry.fromInstanceId === instance);
    const source = this.lists().find(list => currentIds(list).includes(session));
    if (!destination || !slot || !source) return false;
    source.splice(source.findIndex(entry => 'sessionId' in entry && entry.sessionId === session), 1);
    destination[destination.indexOf(slot)] = { sessionId: session };
    this.changed();
    return true;
  }

  save(reopen: boolean, metadata: (session: string) => DashboardPredecessor | undefined, now: number): SavedDashboardLayout {
    const convert = (entries: Entry[]) => entries.flatMap(entry => {
      const slot = 'sessionId' in entry ? metadata(entry.sessionId) : entry;
      return slot ? [slot] : [];
    });
    return { version: 1, outgoingInstanceId: this.instanceId, savedAt: new Date(now).toISOString(), restorePending: reopen,
      newSessionsWindow: this.designated, windows: [...this.windows.values()].map(window => ({ id: window.id,
        entries: convert(window.entries), placement: window.placement, placementObservedAt: window.placementObservedAt })), parked: convert(this.parked) };
  }

  restore(saved: SavedDashboardLayout): void {
    for (const window of saved.windows) this.windows.set(window.id, { ...window, entries: [...window.entries], state: 'opening', focused: 0 });
    this.parked = [...saved.parked];
    this.designated = saved.newSessionsWindow;
    this.changed();
  }
}
