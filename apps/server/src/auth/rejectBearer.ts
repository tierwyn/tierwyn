import type { Request, Response } from 'express';

/**
 * Cookie-only guard. Agents hold a Bearer spawn token; operator surfaces must
 * refuse it. Existing callers (plugins) return 403 `operator only`.
 */
export function rejectBearer(req: Request, res: Response): boolean {
  const auth = req.headers.authorization;
  if (auth && /^bearer\s+/i.test(auth)) {
    res.status(403).json({ error: 'operator only' });
    return true;
  }
  return false;
}
