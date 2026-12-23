import type { RequestListener } from 'node:http';
import { onTestFinished } from 'vitest';
import type { TestDaemon } from './helpers.js';

/** Fail the first requests for one asset and count every attempt, including reloads. */
export function failAssetRequests(td: TestDaemon, asset: string, failures: number) {
  const server = td.daemon['server'];
  const original = server.listeners('request')[0] as RequestListener;
  let requests = 0;
  const intercept: RequestListener = (req, res) => {
    if (new URL(req.url!, 'http://127.0.0.1').pathname === asset && ++requests <= failures) {
      res.writeHead(503, { 'cache-control': 'no-store' });
      res.end();
      return;
    }
    original(req, res);
  };
  server.off('request', original).on('request', intercept);
  onTestFinished(() => { server.off('request', intercept).prependListener('request', original); });
  return () => requests;
}
