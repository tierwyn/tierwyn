import express from 'express';
import type { AddressInfo } from 'net';
import { expect, it, vi } from 'vitest';
import { forwardAsyncErrors } from './asyncErrors.js';
import { apiErrorHandler } from './errorHandler.js';

it('answers 500 when an async handler throws, and keeps serving', async () => {
  forwardAsyncErrors();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const app = express();
  app.get('/boom', async () => { await Promise.resolve(); throw new TypeError('boom'); });
  app.get('/late', async (_req, res) => { res.json({ ok: true }); throw new Error('after reply'); });
  app.get('/ok', (_req, res) => { res.json({ ok: true }); });
  app.use(apiErrorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    expect((await fetch(`${base}/boom`)).status).toBe(500);
    await fetch(`${base}/late`).then((r) => r.text()).catch(() => {});
    expect((await fetch(`${base}/ok`)).status).toBe(200);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
