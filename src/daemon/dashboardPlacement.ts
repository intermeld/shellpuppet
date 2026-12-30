import { randomBytes, randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type WebSocket from 'ws';
import { placementSchema, type DashboardPlacement, type PlacementCheck } from './dashboardLayout.js';
import { closeBounds, fitWindow, measured, provedWindow, targetArea, workArea, type BrowserProcess } from './windowPlacement.js';
import { moveSchema, needProofSchema, peerSchema, probeSchema, waitingSchema, WindowsPlacement } from './windowsPlacement.js';

/** A short-lived Chromium forwarder is never evidence for the process that received its URL. */
export class BrowserChildren {
  private readonly children = new Map<ChildProcess, BrowserProcess>();

  readonly started = (child: ChildProcess, executable: string, profile: string): void => {
    if (!child.pid) return;
    this.children.set(child, { pid: child.pid, executable, profile });
    child.once('exit', () => this.children.delete(child));
  };

  live(): BrowserProcess[] {
    return [...this.children].flatMap(([child, identity]) =>
      child.exitCode === null && child.signalCode === null ? [identity] : []);
  }
}

type Helper = Pick<WindowsPlacement, 'request' | 'stop' | 'warm'>;
type Peer = { pid: number; socket: WebSocket };
const challenge = () => 'ShellPuppet-' + randomBytes(16).toString('hex');
export const FILLED_RESULT = 'Fills the screen. Not maximised, to keep the keyboard where you are working.';
type Observation = (observed: DashboardPlacement, check: PlacementCheck) => void;
type Response = { operationId?: unknown; outcome?: unknown; placement?: unknown };
type PageReply = DashboardPlacement | string;
type Reply = { socket: WebSocket; id: string; op: string; waiting?: boolean; finish: (value: PageReply) => void };
const changed = 'Placement cancelled because the window changed.';
const cancelled = 'Dashboard placement was cancelled.';
const unanswered = 'The dashboard did not answer the placement request.';
const noFrame = 'The dashboard could not report its initial position and size. Its saved place is kept for the next restart.';
const uncertain = 'Could not verify the restored position or size. Check this window manually.';

export function hasPlacementTarget(saved: DashboardPlacement): boolean {
  // A repaired layout can retain just the work area or the maximised state.
  if (saved.position || saved.normalBounds) return true;
  return process.platform === 'win32' && (saved.state === 'maximised' || workArea(saved) !== undefined);
}

/** The existing replay loop registers and places one document at a time. */
export class DashboardPlacementBatch {
  private pending?: Reply;
  private active?: WebSocket;
  private firstProof?: Promise<unknown>;
  private readonly peers = new Map<string, Peer>();
  private stopped = false;

  constructor(private readonly children: Pick<BrowserChildren, 'live'>,
    private readonly helper: Helper | null = process.platform === 'win32' ? new WindowsPlacement() : null) {}

  warm(): void { this.helper?.warm(); }

  /** Overlap the first proof with browser startup. Later launches can be
   * short-lived forwarders, so only probe their actual window owner. */
  prime(pid: number): void {
    if (this.helper && !this.stopped && !this.firstProof) this.firstProof = this.helper.request({ op: 'prove', pid });
  }

  stop(): void {
    this.stopped = true;
    this.peers.clear();
    this.helper?.stop();
    this.pending?.finish(cancelled);
  }

  receive(socket: WebSocket, message: Response): void {
    const request = this.pending;
    if (request?.socket !== socket || request.id !== message.operationId) return;
    // An initially minimised window can supply its first usable frame on
    // this same request. Keep the original deadline, even on repeated reports.
    if (request.op === 'identify' && message.outcome === 'unavailable') {
      request.waiting = true;
      return;
    }
    if (message.outcome === 'changed') return request.finish(changed);
    const result = placementSchema.safeParse(message.placement);
    if (message.outcome === 'ready' && result.success && measured(result.data)) request.finish(result.data);
    else request.finish(request.op === 'identify' ? noFrame : uncertain);
  }

  busy(socket: WebSocket): boolean { return socket === this.active; }

  private ask(socket: WebSocket, op: string, data: object = {}): Promise<PageReply> {
    if (this.stopped) return Promise.resolve(cancelled);
    if (socket.readyState !== socket.OPEN) return Promise.resolve(unanswered);
    return new Promise(resolve => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        const request = this.pending;
        if (request?.id === id) request.finish(request.waiting ? noFrame : unanswered);
      }, 3_000).unref();
      this.pending = { socket, id, op, finish: value => {
        clearTimeout(timer);
        this.pending = undefined;
        resolve(value);
      } };
      socket.send(JSON.stringify({ type: 'window-place', op, operationId: id, ...data }));
    });
  }

  private async afterMove(socket: WebSocket): Promise<PageReply> {
    // Let the frame settle on the daemon clock. A covered page may throttle
    // its own timers, but can answer a socket request immediately.
    await new Promise(resolve => setTimeout(resolve, 350));
    return this.ask(socket, 'observe');
  }

  // A page can acknowledge its title before the desktop has seen it. Only
  // retry a missing title, never an ambiguous match, failed proof or move.
  private async awaitTitle(read: () => Promise<unknown>): Promise<unknown> {
    const until = performance.now() + 2_000;
    while (!this.stopped) {
      const reply = await read();
      if (!waitingSchema.safeParse(reply).success) return reply;
      const remaining = until - performance.now();
      if (remaining <= 0) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(100, remaining)));
    }
    return undefined;
  }

  private async probe(helper: Helper, title: string) {
    // No page reply timer is outstanding during a helper request.
    await this.firstProof;
    const read = () => helper.request({ op: 'probe', title, pids: this.children.live().map(child => child.pid) });
    let response = await this.awaitTitle(read);
    const missing = needProofSchema.safeParse(response);
    if (missing.success && this.children.live().some(child => child.pid === missing.data.needProof)) {
      await helper.request({ op: 'prove', pid: missing.data.needProof });
      response = await read();
    }
    return probeSchema.safeParse(response);
  }

  async place(socket: WebSocket, saved: DashboardPlacement,
    onObserved?: Observation): Promise<string | undefined> {
    this.active = socket;
    let challenged: WebSocket | undefined;
    try {
      const child = this.children.live()[0];
      if (child) this.prime(child.pid);
      const title = this.helper && child ? challenge() : '';
      const initial = await this.ask(socket, 'identify', { title });
      if (typeof initial === 'string') return initial;
      const first = measured(initial);
      if (!first) return noFrame;

      if (title && this.helper) {
        const probe = await this.probe(this.helper, title);
        if (probe.success && !this.stopped) {
          const match = provedWindow(probe.data.windows, this.children.live(), title);
          // Windows virtualises desktop coordinates for this helper. Do not
          // mix those units with CSS when the live measurements disagree.
          const here = workArea(initial);
          const current = here && probe.data.areas.find(a => closeBounds(a, here));
          const area = targetArea(saved, probe.data.areas) ?? (saved.state === 'maximised' ? current : undefined);
          if (match && area && here && current && closeBounds(match.bounds, first)) {
            const bounds = fitWindow(saved, first, area);
            const maximise = saved.state === 'maximised';
            const front = probe.data.foreground;
            const previous = maximise && front ? this.peers.get(front) : undefined;
            let peer: { handle: string; pid: number; title: string } | undefined;
            if (front && previous && previous.socket !== socket && previous.socket.readyState === previous.socket.OPEN) {
              // HWNDs can be recycled. Recheck the still-registered document
              // with a fresh title before letting the two dashboards share focus.
              challenged = previous.socket;
              const token = challenge();
              const helper = this.helper;
              const foreground = await this.ask(challenged, 'foreground', { title: token });
              if (typeof foreground !== 'string') {
                const answer = await this.awaitTitle(() => helper.request({ op: 'peer', handle: front, title: token }));
                if (peerSchema.safeParse(answer).success) peer = { handle: front, pid: previous.pid, title: token };
              }
            }
            const ready = await this.ask(socket, 'confirm');
            if (typeof ready === 'string') return ready;
            const checked = measured(ready);
            if (!checked || !closeBounds(first, checked, 0)) return changed;
            if (!provedWindow(probe.data.windows, this.children.live(), title)) return uncertain;
            if (peer && (challenged?.readyState !== socket.OPEN || !this.children.live().some(c => c.pid === previous?.pid))) {
              peer = undefined;
            }
            const result = moveSchema.safeParse(await this.helper.request({
              op: 'place', title, handle: match.handle, bounds, maximise, peer,
            }));
            if (this.stopped) return cancelled;
            // A lost reply can follow a successful move.
            if (!result.success || result.data.status === 'unverified') return uncertain;
            if (result.data.status === 'changed') return changed;
            if (result.data.status !== 'unavailable') {
              // A covered page may still report the old frame, or the new
              // frame with the previous display. Only Windows can tell us
              // the move did nothing. A person may have put the window back.
              let unchanged = !maximise && result.data.status === 'unchanged';
              const filled = result.data.status === 'filled';
              for (let sample = 0; sample < 2; sample++) {
                const observed = await this.afterMove(socket);
                if (typeof observed === 'string' && observed !== uncertain) return observed;
                const actual = typeof observed === 'string' ? undefined : measured(observed);
                if (typeof observed === 'string' || !actual) {
                  // No whole frame while the window settles, or a person minimised it.
                  unchanged = false;
                  continue;
                }
                const display = workArea(observed);
                unchanged &&= closeBounds(first, actual, 0) && initial.state === observed.state &&
                  !!display && closeBounds(here, display);
                if (!display || !closeBounds(display, area)) continue;
                if (filled) {
                  if (!maximise || !closeBounds(actual, area)) continue;
                } else if (maximise) {
                  // A maximised frame can extend beyond the work area.
                  if (observed.state !== 'maximised' || actual.x > area.x + 3 || actual.y > area.y + 3 ||
                      actual.x + actual.width < area.x + area.width - 3 ||
                      actual.y + actual.height < area.y + area.height - 3) continue;
                } else if (observed.state !== 'normal' || !closeBounds(actual, bounds)) continue;
                this.peers.set(match.handle, { socket, pid: match.pid });
                // A covered document may never send a passive placement report.
                const frame = maximise ? (closeBounds(actual, area) ? area : actual) : bounds;
                onObserved?.(observed, { frame, normalBounds: bounds, area, filled });
                return filled ? FILLED_RESULT : undefined;
              }
              if (!unchanged) return uncertain;
            }
          }
        }
      }

      const area = workArea(initial);
      if (!area) return 'Current work area unknown. Browser placement retained.';
      const bounds = fitWindow(saved, first, area);
      const fit = await this.ask(socket, 'fit', { bounds });
      if (typeof fit === 'string') return fit;
      const observed = await this.afterMove(socket);
      if (typeof observed === 'string') return observed;
      const actual = measured(observed);
      const display = workArea(observed);
      if (!actual || !closeBounds(actual, bounds) || !display || !closeBounds(display, area) ||
          !observed.state || observed.state === 'unknown') return uncertain;
      const intended = workArea(saved);
      const keepTarget = (saved.state === 'maximised' && observed.state !== 'maximised') ||
        (intended !== undefined && !closeBounds(intended, display));
      onObserved?.(observed, { frame: bounds, normalBounds: bounds, area, keepTarget });
      return 'Used browser placement on the current display.' + (saved.state === 'maximised' ? ' Maximise manually.' : '');
    } catch {
      return uncertain;
    } finally {
      this.active = undefined;
      if (challenged && challenged.readyState === challenged.OPEN) {
        challenged.send(JSON.stringify({ type: 'window-place', op: 'release' }));
      }
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ type: 'window-place', op: 'end' }));
    }
  }
}
