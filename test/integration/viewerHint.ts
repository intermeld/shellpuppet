import { captureViewer } from './browserCapture.js';

/** Read the viewer's hint after the page receives its identity over the session stream. */
export async function captureViewerHint(
  browser: string,
  viewerUrl: string,
  { expected, type = false, whenWatching }: { expected: string; type?: boolean; whenWatching?: () => void },
): Promise<string> {
  const capture = await captureViewer({
    browser,
    viewerUrl,
    width: 900,
    height: 600,
    drive: true,
    probeOnly: true,
    // Windows CI can spend tens of seconds bringing up Chromium and navigating.
    // The identity bar is populated by the daemon's identity frame.
    setupTimeoutMs: 90_000,
    timeoutMs: 30_000,
    probe: `(() => {
      const identity = document.getElementById('identity-meta')?.textContent;
      const connection = document.getElementById('dot');
      return !!(identity && connection && !connection.classList.contains('off') && document.getElementById('mode-hint') &&
        document.querySelector('.xterm-helper-textarea'));
    })()`,
    interact: async ({ evaluate }) => {
      whenWatching?.();
      const readUntil = Date.now() + 15_000;
      for (;;) {
        const hint = String(await evaluate(`(() => {
          const hint = document.getElementById('mode-hint')?.textContent ?? '';
          if (${String(type)} && !hint.includes(${JSON.stringify(expected)})) {
            document.querySelector('.xterm-helper-textarea')?.dispatchEvent(
              new InputEvent('input', { data: 'a', inputType: 'insertText' }));
          }
          return hint;
        })()`));
        if (hint.includes(expected) || Date.now() >= readUntil) return hint;
        await new Promise<void>(resolve => setTimeout(resolve, 1_000));
      }
    },
  });
  return String(capture.probe);
}
