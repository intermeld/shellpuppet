import type { CaptureOptions } from '../../src/daemon/screenshot.js';

type OnEvent = Parameters<NonNullable<CaptureOptions['beforeNavigate']>>[0]['onEvent'];

// Keep only delivery facts outside the renderer so even an unanswered page can
// be diagnosed. A replacement connection must receive its own prompt replay.
export function observeNoticeStream(id: string, onEvent: OnEvent) {
  let current: string | undefined;
  const connection = () => ({ upgradeStatus: null as number | null, closed: false, binaryFrames: 0, stalls: 0, clears: 0 });
  const facts = { id, attempts: 0, ...connection() };
  onEvent('Network.webSocketCreated', ({ requestId, url }) => {
    if (typeof requestId !== 'string' || typeof url !== 'string' ||
        new URL(url).pathname !== `/sessions/${id}/stream`) return;
    current = requestId;
    facts.attempts++;
    Object.assign(facts, connection());
  });
  onEvent('Network.webSocketHandshakeResponseReceived', ({ requestId, response }) => {
    const status = (response as { status?: number })?.status;
    if (requestId === current && typeof status === 'number') facts.upgradeStatus = status;
  });
  onEvent('Network.webSocketClosed', ({ requestId }) => {
    if (requestId === current) facts.closed = true;
  });
  onEvent('Network.webSocketFrameReceived', ({ requestId, response }) => {
    if (requestId !== current) return;
    const { opcode, payloadData } = response as { opcode: number; payloadData: string };
    if (opcode === 2) facts.binaryFrames++;
    if (opcode === 1) {
      try {
        const { type } = JSON.parse(payloadData) as { type?: string };
        if (type === 'prompt-stall') facts.stalls++;
        if (type === 'prompt-clear') facts.clears++;
      } catch { /* Only notice control frames contribute to these counts. */ }
    }
  });
  return facts;
}
