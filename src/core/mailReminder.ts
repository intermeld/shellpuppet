const IDLE_MS = 60_000;
const PASTE_MS = 30_000;

/** The editor may be drawing the body in pieces. Only its complete, exact echo permits Enter. */
type Editor = 'ready' | 'painting' | 'blocked';

interface Terminal {
  screen(): string;
  editor(line?: string): Editor;
  queue(write: () => void): Promise<void>;
  revision(): number;
  paste(line: string): number;
  enter(): void;
  clear(line: string, beforeViewer: boolean, owned: boolean): boolean;
  clearForPerson(): void;
  failed(): void;
  ended(): boolean;
  covered(): boolean;
  displaced(line: string): boolean;
  personWaiting(): boolean;
}

interface Paste {
  line: string;
  current(): boolean;
  revision: number;
  submitAt: number;
  expires: number;
  cancelled: boolean;
}

/** A reminder owns at most one unsent line. It never enters the mail receipt machinery. */
export class MailReminder {
  private idle?: { since: number; screen: string };
  private paste?: Paste;
  private timer?: NodeJS.Timeout;
  private checking = false;
  private queued = false;
  private coveredInput = false;
  private wakeAutomaticClear?: () => void;

  constructor(private readonly terminal: Terminal) {}

  get watching(): boolean { return !!this.idle || (!!this.paste && !this.paste.cancelled); }
  get pending(): boolean { return !!this.paste || this.queued; }
  get unsent(): boolean { return !!this.paste; }

  observe(now: number): boolean {
    if (this.queued) return false;
    if (this.paste) { this.resume(); return false; }
    if (this.terminal.editor() !== 'ready') {
      this.idle = undefined;
      return false;
    }
    this.idle ??= { since: now, screen: this.terminal.screen() };
    return now - this.idle.since >= IDLE_MS;
  }

  /** A changed frame breaks the interval even if the next scan sees the old screen again. */
  repaint(): void {
    if (this.idle && this.terminal.screen() !== this.idle.screen) this.idle = undefined;
    if (this.paste) this.resume();
  }

  unwatch(cancel = false): void {
    this.idle = undefined;
    if (cancel && this.paste) this.paste.cancelled = true;
    if (this.paste) this.resume();
  }

  freshMail(): void {
    if (this.paste || this.queued) this.unwatch(true);
  }

  /** A person has the next input slot. Ownership is enough to clear unseen bytes. */
  beforePersonInput(): void {
    this.idle = undefined;
    const paste = this.paste;
    if (!paste) return;
    paste.cancelled = true;
    try {
      if (this.terminal.covered()) { this.coveredInput = true; return; }
      if (paste.revision !== this.terminal.revision() || this.terminal.displaced(paste.line)) {
        this.finish();
        return;
      }
    } catch {
      this.finish();
      return;
    }
    this.terminal.clearForPerson();
    this.finish();
  }

  interruptAutomaticClear(): void { this.wakeAutomaticClear?.(); }

  private pauseAutomaticClear(ms: number): Promise<void> {
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.wakeAutomaticClear = undefined; resolve(); }, ms);
      this.wakeAutomaticClear = () => { clearTimeout(timer); this.wakeAutomaticClear = undefined; resolve(); };
    });
  }

  /** Automatic writers may wait briefly for exact proof, but yield to a queued person. */
  async beforeAutomaticInput(): Promise<boolean> {
    this.idle = undefined;
    const paste = this.paste;
    if (!paste) return true;
    paste.cancelled = true;
    if (this.terminal.personWaiting() || this.terminal.covered()) return false;
    const deadline = performance.now() + 2000;
    while (paste === this.paste && performance.now() < deadline) {
      if (this.terminal.personWaiting()) return false;
      if (paste.revision !== this.terminal.revision()) { this.finish(); return true; }
      if (this.terminal.displaced(paste.line)) { this.finish(); return true; }
      if (this.terminal.clear(paste.line, true, false)) { this.finish(); return true; }
      await this.pauseAutomaticClear(Math.min(50, deadline - performance.now()));
    }
    if (this.terminal.personWaiting()) return false;
    if (paste !== this.paste) return true;
    if (this.terminal.displaced(paste.line)) { this.finish(); return true; }
    if (this.terminal.covered()) return false;
    // The empty editor was proved immediately before the paste, and the input
    // queue has admitted no other writer. Clear its unseen bytes before yielding.
    if (paste.revision === this.terminal.revision() && this.terminal.clear(paste.line, true, true)) {
      this.finish();
      return true;
    }
    return false;
  }

  offer(line: string, begin: () => boolean, current: () => boolean, offered: () => void): void {
    const idle = this.idle;
    const expires = performance.now() + PASTE_MS;
    this.queued = true;
    void this.terminal.queue(() => {
      this.queued = false;
      if (!idle || idle !== this.idle || performance.now() >= expires || !current() ||
        this.terminal.editor() !== 'ready' || !begin()) { this.idle = undefined; return; }
      this.idle = undefined;
      const delay = this.terminal.paste(line);
      this.paste = { line, current, revision: this.terminal.revision(), submitAt: performance.now() + delay,
        expires, cancelled: false };
      this.arm(delay);
      offered();
    }).catch(() => this.terminal.failed());
  }

  private arm(delay: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.resume(), delay);
    this.timer.unref();
  }

  private finish(): void {
    clearTimeout(this.timer);
    this.paste = undefined;
    this.coveredInput = false;
    this.wakeAutomaticClear?.();
  }

  noteInput(): void {
    if (this.coveredInput && this.paste) this.paste.revision = this.terminal.revision();
    this.coveredInput = false;
  }

  private resume(): void {
    const paste = this.paste;
    if (!paste || this.checking) return;
    this.checking = true;
    void this.terminal.queue(() => {
      this.checking = false;
      if (paste !== this.paste) return;
      if (this.terminal.ended()) return this.finish();
      if (paste.revision !== this.terminal.revision()) return this.finish();
      const editor = paste.cancelled ? 'blocked' : this.terminal.editor(paste.line);
      const now = performance.now();
      if (editor === 'blocked' || now >= paste.expires || !paste.current()) paste.cancelled = true;
      if (paste.cancelled) {
        // Keep recognising a late echo for safe erasure only. Never retry a cancelled Enter.
        clearTimeout(this.timer);
        if (paste.revision !== this.terminal.revision() || this.terminal.displaced(paste.line) ||
          this.terminal.clear(paste.line, false, false)) this.finish();
        else if (now >= paste.expires && this.terminal.clear(paste.line, false, true)) this.finish();
        else this.arm(1000);
      } else if (now < paste.submitAt) {
        this.arm(paste.submitAt - now);
      } else if (editor === 'ready') {
        this.finish();
        this.terminal.enter();
      } else this.arm(paste.expires - now);
    }).catch(() => {
      this.finish();
      this.terminal.failed();
    });
  }
}
