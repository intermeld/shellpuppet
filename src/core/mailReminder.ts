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
  clear(line: string, beforeViewer: boolean): void;
  failed(): void;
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

  constructor(private readonly terminal: Terminal) {}

  get watching(): boolean { return !!this.idle || !!this.paste; }

  observe(now: number): boolean {
    if (this.queued) return false;
    if (this.paste && !this.paste.cancelled) { this.resume(); return false; }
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

  beforeInput(): void {
    this.idle = undefined;
    const paste = this.paste;
    if (!paste) return;
    this.finish();
    if (paste.revision === this.terminal.revision()) this.terminal.clear(paste.line, true);
  }

  offer(line: string, begin: () => boolean, current: () => boolean, offered: () => void): void {
    const idle = this.idle;
    const expires = performance.now() + PASTE_MS;
    this.queued = true;
    void this.terminal.queue(() => {
      this.queued = false;
      if (!begin() || !idle || idle !== this.idle || performance.now() >= expires || !current() ||
        this.terminal.editor() !== 'ready') return;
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
  }

  private resume(): void {
    const paste = this.paste;
    if (!paste || this.checking) return;
    this.checking = true;
    void this.terminal.queue(() => {
      this.checking = false;
      if (paste !== this.paste) return;
      if (paste.revision !== this.terminal.revision()) return this.finish();
      const editor = paste.cancelled ? 'blocked' : this.terminal.editor(paste.line);
      const now = performance.now();
      if (editor === 'blocked' || now >= paste.expires || !paste.current()) paste.cancelled = true;
      if (paste.cancelled) {
        // Keep recognising a late echo for safe erasure only. Never retry a cancelled Enter.
        clearTimeout(this.timer);
        this.terminal.clear(paste.line, false);
        if (paste.revision !== this.terminal.revision()) this.finish();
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
