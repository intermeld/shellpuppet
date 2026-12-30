import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { win32 } from 'node:path';
import { z } from 'zod';
import { boundsSchema } from './dashboardLayout.js';

// Only this constant goes to -Command. Requests and replies use UTF-8 JSON
// lines on private pipes. Never return a command line (it can contain a grant).
export const placementScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class Desktop {
  [DllImport("kernel32")] static extern SafeWaitHandle OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32")] static extern uint WaitForSingleObject(SafeWaitHandle handle, uint timeout);
  static readonly Dictionary<uint, SafeWaitHandle> processes = new Dictionary<uint, SafeWaitHandle>();

  // Pin the process object before querying its command line. A zero-time wait
  // must still report WAIT_TIMEOUT each time we rely on that evidence.
  public static bool Pin(uint pid) {
    if (!processes.ContainsKey(pid)) {
      processes[pid] = OpenProcess(0x00100000, false, pid); // SYNCHRONIZE only
    }
    return Live(pid);
  }
  public static bool Live(uint pid) {
    SafeWaitHandle handle;
    return processes.TryGetValue(pid,out handle) && !handle.IsInvalid &&
      WaitForSingleObject(handle,0) == 258;
  }
  public static void Release() {
    foreach (var handle in processes.Values) handle.Dispose();
    processes.Clear();
  }
  public struct Rect { public int left, top, right, bottom; }
  [StructLayout(LayoutKind.Sequential)]
  public struct Monitor { public int size; public Rect screen, work; public int flags; }
  public delegate bool WindowCallback(IntPtr h, IntPtr data);
  public delegate bool MonitorCallback(IntPtr h, IntPtr dc, IntPtr rect, IntPtr data);
  [DllImport("user32")] static extern bool EnumWindows(WindowCallback f, IntPtr data);
  [DllImport("user32")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonitorCallback f, IntPtr data);
  [DllImport("user32")] static extern bool GetMonitorInfo(IntPtr h, ref Monitor m);
  [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32")] static extern IntPtr GetWindow(IntPtr h, int cmd);
  [DllImport("user32")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32")] static extern bool GetWindowRect(IntPtr h, out Rect r);
  [DllImport("user32")] static extern bool SetWindowPos(IntPtr h, IntPtr z, int x, int y, int w, int height, uint flags);
  [DllImport("user32")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32")] static extern short GetAsyncKeyState(int key);
  [DllImport("user32")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("shell32", CharSet=CharSet.Unicode)] static extern IntPtr CommandLineToArgvW(string line, out int count);
  [DllImport("kernel32")] static extern IntPtr LocalFree(IntPtr h);

  public static string Profile(string line) {
    int n;
    IntPtr argv = CommandLineToArgvW(line, out n);
    if (argv == IntPtr.Zero) return null;
    try {
      string profile = null;
      for (int i=1; i<n; i++) {
        string arg = Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, i * IntPtr.Size));
        if (arg.StartsWith("--type=")) return null;
        if (arg.StartsWith("--user-data-dir=")) {
          if (profile != null) return null;
          profile = arg.Substring("--user-data-dir=".Length);
        }
      }
      return profile;
    } finally { LocalFree(argv); }
  }
  public static void LogicalPixels() {
    if (SetThreadDpiAwarenessContext(new IntPtr(-1)) == IntPtr.Zero) throw new InvalidOperationException();
  }
  public static Rect[] WorkAreas() {
    var result = new List<Rect>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (h,dc,r,data) => {
      Monitor m = new Monitor();
      m.size = Marshal.SizeOf(m);
      if (GetMonitorInfo(h, ref m)) result.Add(m.work);
      return true;
    }, IntPtr.Zero);
    return result.ToArray();
  }
  public static long[] Find(string title) {
    var result = new List<long>();
    EnumWindows((h,data) => {
      if (!IsWindowVisible(h) || IsIconic(h) || GetWindow(h,4) != IntPtr.Zero) return true;
      var text = new StringBuilder(256);
      GetWindowText(h,text,text.Capacity);
      if (text.ToString() == title) result.Add(h.ToInt64());
      return true;
    },IntPtr.Zero);
    return result.ToArray();
  }
  public static uint Owner(IntPtr h) {
    uint id;
    GetWindowThreadProcessId(h,out id);
    return id;
  }
  public static Rect Bounds(IntPtr h) {
    Rect r;
    if (!GetWindowRect(h,out r)) throw new InvalidOperationException();
    return r;
  }
  public static bool Same(IntPtr h, uint owner, string title) {
    long[] hits = Find(title);
    return hits.Length == 1 && hits[0] == h.ToInt64() && Live(owner) && Owner(h) == owner &&
      GetAsyncKeyState(1) >= 0 && GetAsyncKeyState(2) >= 0;
  }
  public static string Place(IntPtr h, uint owner, string title, Rect old, bool zoomed,
                             int x, int y, int w, int height, bool maximise,
                             IntPtr peer, uint peerOwner, string peerTitle) {
    bool fits = false;
    Rect work = new Rect();
    foreach (Rect area in WorkAreas()) {
      if (x >= area.left && y >= area.top && x+w <= area.right && y+height <= area.bottom) {
        work = area;
        fits = true;
        break;
      }
    }
    if (!fits) return "unavailable";
    if (!Same(h,owner,title) || !old.Equals(Bounds(h)) || zoomed != IsZoomed(h)) return "changed";
    if (zoomed) {
      ShowWindow(h,4); // SW_SHOWNOACTIVATE
      if (IsZoomed(h) || !Same(h,owner,title)) return "changed";
    }
    // SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER
    bool positioned = SetWindowPos(h,IntPtr.Zero,x,y,w,height,0x214);
    Rect placed = Bounds(h);
    if (!positioned || Math.Abs(placed.left-x)>3 || Math.Abs(placed.top-y)>3 ||
        Math.Abs(placed.right-x-w)>3 || Math.Abs(placed.bottom-y-height)>3) {
      // Restoring a maximised window has already changed it.
      if (!zoomed && old.Equals(placed) && !IsZoomed(h)) return "unchanged";
      // The browser may already have resized its frame for the scale of the
      // new display. Its settled reading decides whether this is the place.
      return maximise ? "unverified" : "placed";
    }
    if (maximise) {
      // SW_MAXIMIZE activates its target. An earlier dashboard must still
      // answer its own fresh title challenge, even in the same browser PID.
      bool trustedPeer = peer != IntPtr.Zero && Same(peer,peerOwner,peerTitle);
      if (!Same(h,owner,title) || !placed.Equals(Bounds(h)) || IsZoomed(h)) return "changed";
      IntPtr front = GetForegroundWindow();
      if (front == h || (trustedPeer && front == peer)) {
        ShowWindow(h,3);
        return IsZoomed(h) ? "placed" : "unverified";
      }
      // Preserve focus in the person's other program. Fit to the work area
      // on this monitor only if that area and our window are still unchanged.
      if (!Array.Exists(WorkAreas(), area => area.Equals(work)) ||
          !Same(h,owner,title) || !placed.Equals(Bounds(h))) return "changed";
      return SetWindowPos(h,IntPtr.Zero,work.left,work.top,work.right-work.left,work.bottom-work.top,0x214)
        ? "filled" : "unverified";
    }
    return "placed";
  }
}
"@
function Convert-Rectangle($r) {
  return @{x=$r.left; y=$r.top; width=($r.right-$r.left); height=($r.bottom-$r.top)}
}
$processes = @{}
function Confirm-Browser([uint32]$ownerId) {
  $cached = $processes.ContainsKey($ownerId)
  if (!$cached) {
    $processes[$ownerId] = $null
    if ([Desktop]::Pin($ownerId)) {
      $process = Get-CimInstance Win32_Process -Filter ("ProcessId = " + $ownerId)
      if ($process -and [Desktop]::Live($ownerId)) {
        $processes[$ownerId] = @{executable=$process.ExecutablePath; profile=[Desktop]::Profile($process.CommandLine)}
      }
    }
  }
  return @{cached=$cached; live=($null -ne $processes[$ownerId] -and [Desktop]::Live($ownerId))}
}
function Read-Window($title, $pids) {
  $script:proof = $null
  $hits = [Desktop]::Find($title)
  if ($hits.Length -eq 0) { return @{waiting=$true} }
  if ($hits.Length -ne 1) { return @{windows=@(); areas=@()} }
  $h = [IntPtr]::new([long]$hits[0])
  $ownerId = [Desktop]::Owner($h)
  if ($pids -notcontains $ownerId) { return @{windows=@(); areas=@()} }
  if (!$processes.ContainsKey($ownerId)) { return @{needProof=$ownerId} }
  $process = $processes[$ownerId]
  if (!$process -or ![Desktop]::Live($ownerId)) { return @{windows=@(); areas=@()} }
  $bounds = [Desktop]::Bounds($h)
  $zoomed = [Desktop]::IsZoomed($h)
  $script:proof = @{handle=$h; owner=$ownerId; title=$title; old=$bounds; zoomed=$zoomed}
  $window = @{handle=[string]$hits[0]; pid=$ownerId; title=$title; topLevel=$true; bounds=(Convert-Rectangle $bounds);
    maximised=$zoomed; executable=$process.executable; profile=$process.profile}
  return @{windows=@($window); foreground=[Desktop]::GetForegroundWindow().ToString()
    areas=@([Desktop]::WorkAreas() | ForEach-Object { Convert-Rectangle $_ })}
}
while ($null -ne ($line = [Console]::ReadLine())) {
  try {
    [Desktop]::LogicalPixels()
    $request = ConvertFrom-Json -InputObject $line
    if ($request.op -eq 'prove') {
      $result = Confirm-Browser $request.pid
    } elseif ($request.op -eq 'probe') {
      $result = Read-Window $request.title $request.pids
    } elseif ($request.op -eq 'peer') {
      # Leave the target's proof intact. Place rechecks both windows before activation.
      $hits = [Desktop]::Find($request.title)
      if ($hits.Length -eq 0) { $result = @{waiting=$true} }
      else { $result = @{matched=($hits.Length -eq 1 -and [string]$hits[0] -ceq $request.handle)} }
    } elseif ($request.op -eq 'place') {
      $p = $script:proof
      $script:proof = $null
      if (!$p -or $p.title -cne $request.title -or [string]$p.handle -cne $request.handle) { throw 'expired' }
      $b = $request.bounds
      $peer = $request.peer
      $front = [IntPtr]::new([long]$peer.handle)
      $status = [Desktop]::Place($p.handle,$p.owner,$p.title,$p.old,$p.zoomed,$b.x,$b.y,$b.width,$b.height,
        $request.maximise,$front,[uint32]$peer.pid,[string]$peer.title)
      $result = @{status=$status}
    } else { throw 'unknown operation' }
    [Console]::WriteLine((ConvertTo-Json -InputObject $result -Compress -Depth 5))
  } catch {
    [Console]::WriteLine('{}')
  }
}
[Desktop]::Release()
`;

export const waitingSchema = z.object({ waiting: z.literal(true) }).strict();
export const peerSchema = z.object({ matched: z.literal(true) }).strict();
export const needProofSchema = z.object({ needProof: z.number().int().positive() });
export const probeSchema = z.object({
  areas: z.array(boundsSchema).max(256),
  foreground: z.string().optional(),
  windows: z.array(z.object({
    handle: z.string().regex(/^[0-9]+$/), pid: z.number().int().positive(),
    executable: z.string(), profile: z.string(), title: z.string(), topLevel: z.boolean(),
    bounds: boundsSchema, maximised: z.boolean(),
  })).max(1),
});

export const moveSchema = z.object({ status: z.enum(['changed', 'placed', 'filled', 'unchanged', 'unverified', 'unavailable']) });

/** One serial helper for the entire replay. A timeout poisons the pipe. */
export class WindowsPlacement {
  private child?: ChildProcessWithoutNullStreams;
  private reply?: (result: unknown) => void;
  private stopped = false;
  private buffer = '';

  warm(): void {
    if (this.stopped || this.child) return;
    try { this.start(); } catch { this.stop(); }
  }

  private start(): ChildProcessWithoutNullStreams {
    const exe = win32.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-Command', placementScript], {
      cwd: win32.dirname(exe), windowsHide: true, shell: false,
    });
    this.child = child;
    child.once('error', () => this.stop());
    child.once('exit', () => this.stop());
    child.stdin.on('error', () => this.stop());
    child.stderr.resume();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      if (this.buffer.length > 64 * 1024 || !this.reply) return this.stop();
      if (!this.buffer.endsWith('\n')) return;
      try {
        const parsed: unknown = JSON.parse(this.buffer);
        this.buffer = '';
        this.reply(parsed);
      } catch { this.stop(); }
    });
    return child;
  }

  request(data: { op: string; [key: string]: unknown }): Promise<unknown> {
    if (this.stopped || this.reply) return Promise.resolve(null);
    return new Promise(resolve => {
      // Only a process proof can run the comparatively slow CIM query.
      const timer = setTimeout(() => this.stop(), data.op === 'prove' ? 30_000 : 5_000).unref();
      this.reply = value => {
        this.reply = undefined;
        clearTimeout(timer);
        resolve(value);
      };
      try {
        const child = this.child ?? this.start();
        child.stdin.write(JSON.stringify(data) + '\n');
      } catch { this.stop(); }
    });
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.reply?.(null);
    const child = this.child;
    if (!child) return;
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 2_000).unref();
    }
  }
}
