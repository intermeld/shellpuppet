import { freemem } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { CaptureFailure, captureViewer as capture, type CaptureOptions } from '../../src/daemon/screenshot.js';
import { monitorCapture } from './captureMonitor.js';
import { logCiBrowserStartupStderr } from './browserStderr.js';
import { monitorLinuxCaptures } from './linuxCaptureMonitor.js';

function transportFailure(message: string): string | undefined {
  if (message.includes('browser did not expose DevTools')) return 'no DevTools endpoint';
  if (message.includes('DevTools did not accept the connection')) return 'DevTools handshake expired';
  if (message.includes('DevTools connection closed during')) return 'DevTools connection closed';
  if (message.includes('DevTools did not answer Runtime.evaluate in time')) {
    return message.includes('page did not answer') ? 'page evaluation unanswered' : undefined;
  }
  const setup = /DevTools did not answer (Target\.(?:setDiscoverTargets|createTarget|attachToTarget|closeTarget)|Page\.(?:enable|bringToFront|addScriptToEvaluateOnNewDocument|navigate)|Emulation\.(?:setCPUThrottlingRate|setDeviceMetricsOverride)) in time\./.exec(message);
  if (setup) return setup[1] + ' unanswered';
  if (/DevTools did not answer [\w.]+ in time/.test(message)) return 'DevTools command unanswered';
}

export function checkCaptureTransport(error: unknown): void {
  const reason = transportFailure(String(error));
  if (reason) throw new Error(`runner stalled: ${reason}`);
}

export type TestCaptureOptions = CaptureOptions & {
  /** Only counts, flags and known fixture values belong in a failure report. */
  failureFacts?: () => object;
  /** Record same-origin asset failures before the page navigates. */
  captureNetwork?: boolean;
};

type AssetFailure = { url: string; startedMs: number; durationMs: number; status?: number; error?: string };

function assetNetworkTrace(origin: string) {
  const started = Date.now();
  const requests = new Map<string, { url: string; at: number; status?: number }>();
  const failures = new Map<string, AssetFailure>();
  const assetPath = (raw: string): string | null => {
    try {
      const url = new URL(raw);
      if (url.origin !== origin || !/^\/(?:viewer|vendor)\//.test(url.pathname) && url.pathname !== '/favicon.ico') return null;
      return url.pathname; // A dashboard grant or another query must never enter a test log.
    } catch { return null; }
  };
  const failed = (id: string, details: { status?: number; error?: string }) => {
    const request = requests.get(id);
    if (!request || failures.size >= 12 && !failures.has(id)) return;
    failures.set(id, { url: request.url, startedMs: request.at - started,
      durationMs: Date.now() - request.at, ...failures.get(id), ...details });
  };
  const setup: NonNullable<CaptureOptions['beforeNavigate']> = async page => {
    page.onEvent('Network.requestWillBeSent', ({ requestId, request }) => {
      const id = typeof requestId === 'string' ? requestId : null;
      const raw = (request as { url?: unknown } | undefined)?.url;
      const url = typeof raw === 'string' ? assetPath(raw) : null;
      if (id && url) requests.set(id, { url, at: Date.now() });
    });
    page.onEvent('Network.responseReceived', ({ requestId, response }) => {
      const status = (response as { status?: unknown } | undefined)?.status;
      if (typeof requestId !== 'string' || typeof status !== 'number') return;
      const request = requests.get(requestId);
      if (request) request.status = status;
      if (status >= 400 && status <= 599) failed(requestId, { status });
    });
    page.onEvent('Network.loadingFailed', ({ requestId, errorText }) => {
      if (typeof requestId !== 'string') return;
      const error = typeof errorText === 'string' && /^net::[A-Z_]+$/.test(errorText) ? errorText : 'network failure';
      const request = requests.get(requestId);
      failed(requestId, { ...(request?.status === undefined ? {} : { status: request.status }), error });
    });
    page.onEvent('Network.loadingFinished', ({ requestId }) => {
      const failure = typeof requestId === 'string' ? failures.get(requestId) : undefined;
      const request = typeof requestId === 'string' ? requests.get(requestId) : undefined;
      if (failure && request) failure.durationMs = Date.now() - request.at;
    });
    await page.send('Network.enable');
  };
  return { setup, failures: () => [...failures.values()] };
}

// The capture API formats its timings beside arbitrary page text and exceptions.
// Copy only recognised state fields across the test failure boundary.
function captureFacts(message: string) {
  const marker = '; dashboard diagnostics: ';
  const offset = message.indexOf(marker);
  const header = offset >= 0 ? message.slice(0, offset) : message;
  const start = header.lastIndexOf('; capture stage=');
  const metadata = start >= 0 ? header.slice(start) : '';
  const failure = start >= 0 ? header.slice(0, start) : header;
  const setupCommand = /\b(Target\.[A-Za-z]+|Page\.[A-Za-z]+|Emulation\.[A-Za-z]+|Network\.[A-Za-z]+) returned a DevTools error after (\d+) ms/.exec(failure);
  const setupErrorCode = /"code":(-?\d+)/.exec(failure);
  const navigationError = /The capture page navigation failed: (net::ERR_[A-Z_]+)/.exec(failure);
  const setupFailure = setupCommand ? {
    command: setupCommand[1], durationMs: Number(setupCommand[2]),
    code: setupErrorCode ? Number(setupErrorCode[1]) : null,
    reason: /No target with given id/i.test(failure) ? 'target missing'
      : /Session with given id not found/i.test(failure) ? 'session missing'
        : /Target closed|Inspected target navigated or closed/i.test(failure) ? 'target closed'
          : 'DevTools error',
  } : navigationError ? { command: 'Page.navigate', reason: navigationError[1] }
    : undefined;
  const stage = /capture stage=(browser start|DevTools connection|page setup|readiness probe|interaction|read viewport rows|Page\.captureScreenshot|profile cleanup|browser shutdown),/.exec(metadata)?.[1];
  const restartBlocked = /\brestartBlocked=(browser-exit-unconfirmed|deadline-exhausted|profile-cleanup-failed)(?:,|$)/.exec(metadata)?.[1];
  const timings: Record<string, number | null> = {};
  for (const match of metadata.matchAll(/\b(elapsedMs|remainingMs|profileReadyMs|browserSpawnMs|browserSpawnEventMs|firstStderrMs|devToolsListeningMs|portFileWrittenMs|browserReadyMs|devToolsConnectedMs|navigationMs|setupMs|readyMs|browserExitCode|devToolsState|createTargetWaitMs|browserRestartMs|restartRemainingMs)"?[:=](\d+|null)\b/g)) {
    timings[match[1]!] = match[2] === 'null' ? null : Number(match[2]);
  }
  const browserSignal = /browserSignal=(null|SIGTERM|SIGKILL|SIGSEGV|SIGABRT|SIGINT|SIGILL|SIGBUS),/.exec(metadata)?.[1];
  const page: Record<string, unknown> = {};
  if (offset >= 0) {
    const reply = message.slice(offset + marker.length);
    page['answered'] = reply !== 'page did not answer';
    try {
      const data = JSON.parse(reply) as Record<string, unknown> | null;
      if (data && typeof data === 'object') {
        for (const key of ['loaded', 'connected', 'reloaded', 'paneCount', 'streamCount', 'arrangements', 'pendingFrames', 'longTasks', 'longestTaskMs',
          'scriptErrors', 'resourceErrors', 'unhandledRejections', 'cspViolations', 'inlineCspViolations',
          'assetsReady', 'dashboardStarted', 'assetErrorVisible', 'pageMs', 'panes', 'rowCount', 'markerVisible', 'promptReplayCount', 'visibleHeadingCount']) {
          if (typeof data[key] === 'boolean' || Number.isFinite(data[key])) page[key] = data[key];
        }
        if (Array.isArray(data['openPaneStreams'])) page['openPaneStreams'] = data['openPaneStreams'].length;
        if (Array.isArray(data['cspLines'])) page['cspLines'] = data['cspLines'].filter((line: unknown) =>
          typeof line === 'number' && Number.isInteger(line) && line >= 0 && line < 10_000).slice(0, 5);
        if (Array.isArray(data['missingAssets'])) page['missingAssets'] = data['missingAssets'].filter((asset: unknown) =>
          typeof asset === 'string' && ['/vendor/xterm.js', '/viewer/pane.js', '/viewer/dashboard-layout.js',
            '/viewer/dashboard-folders.js', '/viewer/dashboard-launcher.js', '/vendor/xterm.css', '/viewer/dashboard.css'].includes(asset));
        if (Array.isArray(data['visibilityChanges'])) page['visibilityChanges'] = data['visibilityChanges']
          .flatMap((change: unknown) => {
            const value = change as { at?: unknown; state?: unknown } | null;
            return value && typeof value.at === 'number' && Number.isFinite(value.at) && value.at >= 0 &&
              (value.state === 'visible' || value.state === 'hidden')
              ? [{ at: value.at, state: value.state }] : [];
          }).slice(0, 10);
        if (Array.isArray(data['panes'])) {
          page['panes'] = data['panes'].map((pane: unknown) => {
            const { id, size, textarea } = (pane ?? {}) as Record<string, unknown>;
            return {
              id: typeof id === 'string' && /^s\d+$/.test(id) ? id : null,
              size: typeof size === 'string' && /^(?:\d+×\d+(?: \((?:fixed|following)\))?)?$/.test(size) ? size : null,
              textarea: textarea === true,
            };
          });
        }
        for (const key of ['mode', 'visibility', 'documentVisibility', 'readyState', 'fonts', 'paneScript', 'terminalScript']) {
          const value = data[key];
          if (typeof value === 'string' && ['viewer', 'dashboard', 'visible', 'hidden', 'loading', 'loaded', 'interactive', 'complete', 'object', 'function',
            'undefined']
            .includes(value)) page[key] = value;
        }
      }
    } catch { /* A failed probe may have no structured reply. */ }
  }
  return { stage, ...timings, browserSignal, setupFailure, restartBlocked, page };
}

/** Keep browser transport failures separate from assertions made by a responding page. */
export async function captureViewer({ failureFacts, captureNetwork, ...options }: TestCaptureOptions): ReturnType<typeof capture> {
  const cpuRate = Number(process.env['SP_TEST_BROWSER_CPU_RATE'] || '1');
  const runnerTemp = process.env['RUNNER_TEMP'];
  const profileRoot = !options.profileRoot && runnerTemp && process.env['SP_CI_CAPTURE_PASS'] === 'isolated'
    ? join(runnerTemp, 'isolated-captures') : undefined;
  const monitor = profileRoot ? monitorCapture(profileRoot) : undefined;
  const linux = process.platform === 'linux' && process.env['CI'] === 'true' && process.env['SP_CI_CAPTURE_PASS'] === 'isolated'
    ? monitorLinuxCaptures() : undefined;
  const earlierAttempts: object[] = [];
  const lag = monitorEventLoopDelay({ resolution: 100 });
  const freeBeforeMiB = Math.round(freemem() / 2 ** 20);
  const network = captureNetwork ? assetNetworkTrace(new URL(options.viewerUrl).origin) : undefined;
  lag.enable();
  try {
    return await capture({ ...options,
      onBrowserRestart: failure => {
        earlierAttempts.push({ ...captureFacts(failure.message), browserStartup: failure.browserStartup });
        options.onBrowserRestart?.(failure);
      },
      ...(linux ? { onBrowserSpawn: (child: Parameters<NonNullable<CaptureOptions['onBrowserSpawn']>>[0], profile: string) => {
        linux.observe(child, profile);
        options.onBrowserSpawn?.(child, profile);
      } } : {}),
      onBrowserStartupStderr: tail => {
        logCiBrowserStartupStderr(tail);
        options.onBrowserStartupStderr?.(tail);
      },
      ...(cpuRate > 1 && options.cpuThrottlingRate === undefined ? { cpuThrottlingRate: cpuRate } : {}),
      ...(profileRoot ? { profileRoot } : {}),
      ...(network ? { beforeNavigate: async (page: Parameters<NonNullable<CaptureOptions['beforeNavigate']>>[0]) => {
        await network.setup(page);
        await options.beforeNavigate?.(page);
      } } : {}) });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const reason = transportFailure(message);
    const details = { ...captureFacts(message),
      ...(error instanceof CaptureFailure && error.browserStartup !== undefined ? { browserStartup: error.browserStartup } : {}),
      ...(earlierAttempts.length ? { earlierAttempts } : {}),
      test: failureFacts?.(), assetFailures: network?.failures(),
      freeBeforeMiB, freeAfterMiB: Math.round(freemem() / 2 ** 20), browser: monitor?.details(),
      linuxBrowser: linux?.details(),
      maxWorkerDelayMs: lag.count ? Math.round(lag.max / 1e6) : null };
    // eslint-disable-next-line preserve-caught-error -- Vitest prints the cause, including private URLs and paths.
    throw new Error(`${reason ? 'runner stalled: ' + reason : 'Browser capture failed'}; ${JSON.stringify(details)}`);
  } finally {
    lag.disable();
    linux?.stop();
    await monitor?.stop();
  }
}
