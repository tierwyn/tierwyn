import { createRequire } from 'module';
import type { NextFunction, Request, Response } from 'express';

type Handler = (req: Request, res: Response, next: NextFunction) => unknown;
interface LayerProto { handle_request(this: { handle: Handler }, req: Request, res: Response, next: NextFunction): void }

/**
 * Express 4 ignores the promise an async handler returns, so a throw there became an unhandled
 * rejection and ended the hub with every running chat. Send it to the error handler instead.
 * ponytail: patches Express 4's Layer; delete when on Express 5, which does this itself.
 */
export function forwardAsyncErrors(): void {
  const { prototype } = createRequire(import.meta.url)('express/lib/router/layer.js') as { prototype: LayerProto };
  prototype.handle_request = function (req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) { next(); return; }
    try {
      const out = fn(req, res, next);
      if (out instanceof Promise) out.catch((err: unknown) => next(err ?? new Error('handler rejected')));
    } catch (err) {
      next(err);
    }
  };
}

/** Same net for work outside a request (timers, fire-and-forget). Uncaught exceptions still exit. */
export function logUnhandledRejections(): void {
  process.on('unhandledRejection', (reason) => {
    console.error('[Tierwyn] unhandled rejection (hub kept running):', reason);
  });
}
