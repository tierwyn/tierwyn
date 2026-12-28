/** Sends one voice turn, riding out an API restart: waits for the server, reopens the call it forgot,
 *  then sends the same turn again. Nothing was spoken or forwarded yet, because no reply had begun. */

export const RECONNECT_WAIT_MS = 2000;
export const RECONNECT_TRIES = 20;
export const SERVER_LOST = 'Connection to the server lost. Reconnecting…';

/** The web proxy answers an empty 5xx when it cannot reach the API; the API's own errors have a body. */
async function serverUnreachable(res: Response): Promise<boolean> {
  if (res.status === 502 || res.status === 503 || res.status === 504) return true;
  return res.status === 500 && !(await res.clone().text()).trim();
}

/** 404 `call_lost`: the server does not know this call (it restarted). A plain 404 means it was ended. */
async function callLost(res: Response): Promise<boolean> {
  if (res.status !== 404) return false;
  const body = await res.clone().json().catch(() => null) as { code?: string } | null;
  return body?.code === 'call_lost';
}

const isNetworkError = (err: unknown) => err instanceof TypeError
  || ((err as { status?: number } | null)?.status ?? 0) >= 500;

export async function sendWithReconnect(o: {
  send: () => Promise<Response>;
  /** Start the call again on the restarted server. */
  reopen: () => Promise<void>;
  onLost: () => void;
  signal: AbortSignal;
  waitMs?: number;
  tries?: number;
}): Promise<Response> {
  let reopened = false;
  for (let left = o.tries ?? RECONNECT_TRIES; ; left--) {
    try {
      const res = await o.send();
      if (!reopened && await callLost(res)) {
        await o.reopen();
        reopened = true;
        continue;
      }
      if (!(await serverUnreachable(res))) return res;
    } catch (err) {
      if (!isNetworkError(err)) throw err;
    }
    o.signal.throwIfAborted();
    if (left <= 1) throw new Error('Could not reach the server. Hang up and call again.');
    o.onLost();
    await new Promise((r) => setTimeout(r, o.waitMs ?? RECONNECT_WAIT_MS));
    o.signal.throwIfAborted();
  }
}
