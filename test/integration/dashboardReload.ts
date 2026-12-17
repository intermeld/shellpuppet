import type { CaptureOptions } from '../../src/daemon/screenshot.js';

type ReloadPage = Pick<Parameters<NonNullable<CaptureOptions['interact']>>[0], 'send' | 'onEvent'>;

/** Wait until the replacement top-level document can take a probe. */
export async function reloadDashboard({ send, onEvent }: ReloadPage, deadline: number): Promise<void> {
  await send('Page.setLifecycleEventsEnabled', { enabled: true });
  const { frameTree: { frame } } = await send('Page.getFrameTree') as {
    frameTree: { frame: { id: string; loaderId: string } } };
  let unsubscribe = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const loaded = new Promise<boolean>(resolve => {
    unsubscribe = onEvent('Page.lifecycleEvent', event => {
      if (event['name'] === 'load' && event['frameId'] === frame.id &&
          typeof event['loaderId'] === 'string' && event['loaderId'] !== frame.loaderId) resolve(true);
    });
    timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
  });
  try {
    // The command reply alone does not establish a new evaluation context.
    await send('Page.reload', { loaderId: frame.loaderId });
    if (!await loaded) throw new Error('Replacement dashboard document did not load');
  } finally {
    unsubscribe();
    clearTimeout(timer);
  }
}
