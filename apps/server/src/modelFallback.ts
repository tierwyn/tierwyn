export type ModelFailureKind =
  | 'rate_limit' | 'auth' | 'server' | 'network' | 'timeout' | 'not_found'
  | 'bad_request' | 'empty' | 'unavailable' | 'refusal' | 'failed';

export class ModelCallError extends Error {
  constructor(message: string, readonly kind: ModelFailureKind, readonly status?: number) {
    super(message);
    this.name = 'ModelCallError';
  }
}

export const QUOTA_ERROR_RE =
  /rate.?limit|\b429\b|\b(?:code|error)\s*[:= ]\s*(?:1113|1308)\b|quota|usage limit|limit exhausted|insufficient balance|no resource package|too many requests|weekly limit|5-hour limit|credits? exhausted|credit balance is too low|hit your (?:session |weekly |5-hour )?limit/i;

export function classifyModelError(err: unknown): ModelFailureKind {
  if (err instanceof ModelCallError) return err.kind;
  const msg = err instanceof Error ? err.message : String(err);
  if (/timed? ?out/i.test(msg)) return 'timeout';
  if (/\b40[13]\b|unauthori[sz]ed|not logged in/i.test(msg)) return 'auth';
  if (QUOTA_ERROR_RE.test(msg)) return 'rate_limit';
  if (/empty text/i.test(msg)) return 'empty';
  if (/ENOENT/.test(msg)) return 'unavailable';
  if (err instanceof TypeError && /fetch failed/i.test(msg)) return 'network';
  return 'failed';
}

export interface ModelAttempt { label: string; kind: ModelFailureKind | 'ok'; ms: number }
export interface AttemptBudget {
  timeoutSecs: number;
  remainingSecs: () => number;
}

const KIND_WORDING: Record<ModelFailureKind, string> = {
  rate_limit: 'rate limited or out of quota',
  auth: 'sign-in or key rejected',
  server: 'server error',
  network: 'unreachable',
  timeout: 'timed out',
  not_found: 'model not found',
  bad_request: 'request rejected',
  empty: 'empty answer',
  unavailable: 'not set up',
  refusal: 'declined',
  failed: 'failed',
};

export function failureKindWording(kind: ModelFailureKind): string {
  return KIND_WORDING[kind];
}

function statusOf(err: unknown): number | undefined {
  return err instanceof ModelCallError ? err.status : undefined;
}

function remainingFrom(
  startedAt: number,
  totalSecs: number,
  laterDeadlineAt: number | undefined,
  afterFirst: boolean,
): number {
  const elapsed = (Date.now() - startedAt) / 1000;
  let rem = totalSecs - elapsed;
  if (afterFirst && laterDeadlineAt != null) {
    rem = Math.min(rem, (laterDeadlineAt - Date.now()) / 1000);
  }
  return rem;
}

function logFailure(
  logTag: string,
  index: number,
  total: number,
  label: string,
  kind: ModelFailureKind,
  status: number | undefined,
  ms: number,
): void {
  const statusBit = status != null ? ` (${status})` : '';
  console.warn(`[${logTag}] attempt ${index}/${total} ${label} failed: ${kind}${statusBit} after ${ms}ms`);
}

export const RATE_LIMIT_COOLDOWN_MS = 10 * 60_000;
const coolUntil = new Map<string, number>();

export function resetModelCooldowns(): void {
  coolUntil.clear();
}

function isCooling(key: string | undefined, now: number): boolean {
  if (!key) return false;
  const until = coolUntil.get(key);
  if (until == null) return false;
  if (until <= now) {
    coolUntil.delete(key);
    return false;
  }
  return true;
}

export async function runWithFallbacks<E extends { label: string; fallbackIndex?: number; cooldownKey?: string; usageLimited?: boolean }>(
  entries: readonly E[],
  run: (entry: E, budget: AttemptBudget | undefined) => Promise<string>,
  opts: {
    logTag: string;
    attemptSecs: number;
    totalSecs: number;
    laterDeadlineAt?: number;
    shouldContinue?: () => boolean;
  },
): Promise<{ text: string; entry: E; attempts: ModelAttempt[] }> {
  if (entries.length === 1) {
    const entry = entries[0]!;
    const t0 = Date.now();
    // Primary-only keeps today's undefined budget. A lone usable fallback
    // (primary skipped) still has to honour the list ceiling.
    const budget: AttemptBudget | undefined = (entry.fallbackIndex ?? 0) > 0
      ? {
        timeoutSecs: Math.max(1, Math.floor(Math.min(opts.attemptSecs, opts.totalSecs))),
        remainingSecs: () => remainingFrom(t0, opts.totalSecs, undefined, false),
      }
      : undefined;
    try {
      const text = await run(entry, budget);
      if (entry.cooldownKey) coolUntil.delete(entry.cooldownKey);
      return { text, entry, attempts: [{ label: entry.label, kind: 'ok', ms: Date.now() - t0 }] };
    } catch (err) {
      if (entry.cooldownKey && classifyModelError(err) === 'rate_limit') {
        coolUntil.set(entry.cooldownKey, Date.now() + RATE_LIMIT_COOLDOWN_MS);
      }
      throw err;
    }
  }

  const startedAt = Date.now();
  const warm: E[] = [];
  const cooled: E[] = [];
  for (const e of entries) {
    if (isCooling(e.cooldownKey, startedAt) || e.usageLimited) cooled.push(e);
    else warm.push(e);
  }
  const ordered = cooled.length > 0 && warm.length > 0 ? [...warm, ...cooled] : entries;
  if (ordered !== entries) {
    for (const e of cooled) {
      const reason = isCooling(e.cooldownKey, startedAt) ? 'cooling down' : 'usage card limited';
      console.warn(`[${opts.logTag}] ${e.label} ${reason}, trying it last`);
    }
  }

  const attempts: ModelAttempt[] = [];
  let lastErr: unknown;
  let lastKind: ModelFailureKind = 'failed';
  let skippedOutOfTime = 0;

  for (let i = 0; i < ordered.length; i++) {
    if (i > 0 && opts.shouldContinue && !opts.shouldContinue()) {
      throw lastErr;
    }
    const remaining = remainingFrom(startedAt, opts.totalSecs, opts.laterDeadlineAt, i > 0);
    const timeoutSecs = Math.floor(Math.min(opts.attemptSecs, remaining));
    if (timeoutSecs < 1) {
      skippedOutOfTime = ordered.length - i;
      break;
    }

    const entry = ordered[i]!;
    const budget: AttemptBudget = {
      timeoutSecs,
      remainingSecs: () => remainingFrom(startedAt, opts.totalSecs, opts.laterDeadlineAt, i > 0),
    };
    const t0 = Date.now();
    try {
      const text = await run(entry, budget);
      const ms = Date.now() - t0;
      if (!text || text.trim().length === 0) {
        lastKind = 'empty';
        lastErr = new ModelCallError('empty text', 'empty');
        attempts.push({ label: entry.label, kind: 'empty', ms });
        logFailure(opts.logTag, i + 1, ordered.length, entry.label, 'empty', undefined, ms);
        continue;
      }
      if (entry.cooldownKey) coolUntil.delete(entry.cooldownKey);
      attempts.push({ label: entry.label, kind: 'ok', ms });
      return { text, entry, attempts };
    } catch (err) {
      const ms = Date.now() - t0;
      const kind = classifyModelError(err);
      lastKind = kind;
      lastErr = err;
      if (entry.cooldownKey && kind === 'rate_limit') {
        coolUntil.set(entry.cooldownKey, Date.now() + RATE_LIMIT_COOLDOWN_MS);
      }
      attempts.push({ label: entry.label, kind, ms });
      logFailure(opts.logTag, i + 1, ordered.length, entry.label, kind, statusOf(err), ms);
      if (kind === 'refusal') throw err;
    }
  }

  const tried = attempts.map((a) => `${a.label} (${failureKindWording(a.kind === 'ok' ? 'failed' : a.kind)})`);
  let message = `All models failed: ${tried.join('; ')}.`;
  if (skippedOutOfTime > 0) {
    message += ` ${skippedOutOfTime} not tried: out of time.`;
  }
  throw new ModelCallError(message, lastKind);
}
