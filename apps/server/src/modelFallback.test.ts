import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { httpFailureKind } from './adapters/whisper.js';
import {
  ModelCallError,
  RATE_LIMIT_COOLDOWN_MS,
  classifyModelError,
  resetModelCooldowns,
  runWithFallbacks,
} from './modelFallback.js';

beforeEach(() => {
  resetModelCooldowns();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('classifyModelError', () => {
  it('returns the kind of a ModelCallError', () => {
    expect(classifyModelError(new ModelCallError('x', 'auth', 401))).toBe('auth');
  });

  it('matches common messages and never infers refusal', () => {
    expect(classifyModelError(new Error('cleanup timed out after 20s'))).toBe('timeout');
    expect(classifyModelError(new Error('timeout'))).toBe('timeout');
    expect(classifyModelError(new Error('rate-limit hit'))).toBe('rate_limit');
    expect(classifyModelError(new Error('HTTP 429'))).toBe('rate_limit');
    expect(classifyModelError(new Error('quota exceeded'))).toBe('rate_limit');
    expect(classifyModelError(new Error('usage limit'))).toBe('rate_limit');
    expect(classifyModelError(new Error('Weekly/Monthly Limit Exhausted'))).toBe('rate_limit');
    expect(classifyModelError(new Error('Z.AI error 1113'))).toBe('rate_limit');
    expect(classifyModelError(new Error('Insufficient balance or no resource package'))).toBe('rate_limit');
    expect(classifyModelError(new Error('code 1308'))).toBe('rate_limit');
    expect(classifyModelError(new Error('too many requests'))).toBe('rate_limit');
    expect(classifyModelError(new Error('weekly limit reached'))).toBe('rate_limit');
    expect(classifyModelError(new Error('5-hour limit reached'))).toBe('rate_limit');
    expect(classifyModelError(new Error('Credit balance is too low'))).toBe('rate_limit');
    expect(classifyModelError(new Error("You've hit your limit"))).toBe('rate_limit');
    expect(classifyModelError(new Error("You've hit your session limit"))).toBe('rate_limit');
    expect(classifyModelError(new Error('failed after 1113 ms'))).toBe('failed');
    expect(classifyModelError(new Error('401 unauthorized'))).toBe('auth');
    expect(classifyModelError(new Error('not logged in'))).toBe('auth');
    expect(classifyModelError(new Error('cleanup returned empty text'))).toBe('empty');
    expect(classifyModelError(new Error("spawn claude ENOENT"))).toBe('unavailable');
    expect(classifyModelError(new TypeError('fetch failed'))).toBe('network');
    expect(classifyModelError(new Error('content_filter refusal'))).toBe('failed');
    expect(classifyModelError(new Error('secret prompt text'))).toBe('failed');
  });
});

describe('runWithFallbacks', () => {
  it('tries in order and stops at the first success', async () => {
    const run = vi.fn(async (entry: { label: string }) => {
      if (entry.label === 'A') throw new Error('nope');
      if (entry.label === 'B') return 'ok';
      throw new Error('C should not run');
    });
    const result = await runWithFallbacks(
      [{ label: 'A' }, { label: 'B' }, { label: 'C' }],
      run,
      { logTag: 't', attemptSecs: 10, totalSecs: 20 },
    );
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[2]).toBeUndefined();
    expect(result.entry.label).toBe('B');
    expect(result.text).toBe('ok');
    expect(result.attempts.map((a) => ({ label: a.label, kind: a.kind }))).toEqual([
      { label: 'A', kind: 'failed' },
      { label: 'B', kind: 'ok' },
    ]);
  });

  it('single entry passes no budget and rethrows the same error', async () => {
    const original = new Error('primary boom');
    const run = vi.fn(async (_entry: { label: string }, budget: unknown) => {
      expect(budget).toBeUndefined();
      throw original;
    });
    await expect(runWithFallbacks(
      [{ label: 'A' }],
      run,
      { logTag: 't', attemptSecs: 10, totalSecs: 20 },
    )).rejects.toBe(original);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![1]).toBeUndefined();
  });

  it('single usable fallback gets min(attemptSecs, totalSecs)', async () => {
    const run = vi.fn(async (_entry: { label: string }, budget: { timeoutSecs: number } | undefined) => {
      expect(budget?.timeoutSecs).toBe(150);
      return 'ok';
    });
    const result = await runWithFallbacks(
      [{ label: 'B', fallbackIndex: 1 }],
      run,
      { logTag: 't', attemptSecs: 600, totalSecs: 150 },
    );
    expect(result.text).toBe('ok');
    expect(run.mock.calls[0]![1]).toMatchObject({ timeoutSecs: 150 });
  });

  it('a refusal stops the list', async () => {
    const refusal = new ModelCallError('declined', 'refusal');
    const run = vi.fn(async (entry: { label: string }) => {
      if (entry.label === 'A') throw refusal;
      return 'nope';
    });
    await expect(runWithFallbacks(
      [{ label: 'A' }, { label: 'B' }],
      run,
      { logTag: 't', attemptSecs: 10, totalSecs: 20 },
    )).rejects.toBe(refusal);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('blank text moves on', async () => {
    const run = vi.fn(async (entry: { label: string }) => {
      if (entry.label === 'A') return '  ';
      return 'from-B';
    });
    const result = await runWithFallbacks(
      [{ label: 'A' }, { label: 'B' }],
      run,
      { logTag: 't', attemptSecs: 10, totalSecs: 20 },
    );
    expect(result.text).toBe('from-B');
    expect(result.entry.label).toBe('B');
    expect(result.attempts[0]).toMatchObject({ label: 'A', kind: 'empty' });
  });

  it('total deadline holds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const run = vi.fn(async (entry: { label: string }, budget: { timeoutSecs: number } | undefined) => {
      if (entry.label === 'A') {
        expect(budget?.timeoutSecs).toBe(120);
        vi.advanceTimersByTime(120_000);
        throw new Error('A');
      }
      if (entry.label === 'B') {
        expect(budget?.timeoutSecs).toBe(30);
        vi.advanceTimersByTime(30_000);
        throw new Error('B');
      }
      throw new Error('C should not run');
    });
    await expect(runWithFallbacks(
      [{ label: 'A' }, { label: 'B' }, { label: 'C' }],
      run,
      { logTag: 't', attemptSecs: 120, totalSecs: 150 },
    )).rejects.toThrow(/1 not tried: out of time/);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('lock limit applies only after the first attempt', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const laterDeadlineAt = Date.now() - 1;
    const run = vi.fn(async (entry: { label: string }, budget: { timeoutSecs: number } | undefined) => {
      if (entry.label === 'A') {
        expect(budget?.timeoutSecs).toBe(60);
        throw new Error('A');
      }
      throw new Error('B should not run');
    });
    await expect(runWithFallbacks(
      [{ label: 'A' }, { label: 'B' }],
      run,
      { logTag: 't', attemptSecs: 60, totalSecs: 120, laterDeadlineAt },
    )).rejects.toThrow(/1 not tried: out of time/);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('shouldContinue false starts nothing more', async () => {
    const original = new Error('A failed');
    const run = vi.fn(async (entry: { label: string }) => {
      if (entry.label === 'A') throw original;
      return 'B';
    });
    await expect(runWithFallbacks(
      [{ label: 'A' }, { label: 'B' }],
      run,
      { logTag: 't', attemptSecs: 10, totalSecs: 20, shouldContinue: () => false },
    )).rejects.toBe(original);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('error and logs carry no provider text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const run = vi.fn(async (entry: { label: string }) => {
      if (entry.label === 'A') throw new Error('secret prompt text');
      throw new Error('secret prompt text');
    });
    let caught: unknown;
    try {
      await runWithFallbacks(
        [{ label: 'A' }, { label: 'B' }],
        run,
        { logTag: 'sidecar enhance', attemptSecs: 10, totalSecs: 20 },
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ModelCallError);
    const message = (caught as Error).message;
    expect(message).not.toContain('secret prompt text');
    expect(message).toMatch(/All models failed: A \(failed\); B \(failed\)\./);
    expect(message).not.toMatch(/not tried/);
    const logged = warn.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
    expect(logged).not.toContain('secret prompt text');
    expect(logged).toMatch(/\[sidecar enhance\] attempt 1\/2 A failed: failed after \d+ms/);
  });

  it('cools down a rate-limited target and tries it last for 10 minutes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const run = vi.fn(async (entry: { label: string }) => {
      if (entry.label === 'A') throw new ModelCallError('HTTP 429', 'rate_limit', 429);
      return 'from-B';
    });
    const entries = [
      { label: 'A', cooldownKey: 'k:A' },
      { label: 'B', cooldownKey: 'k:B' },
    ];

    // First call: A fails with 429, B answers.
    const r1 = await runWithFallbacks(entries, run, { logTag: 'sidecar btw', attemptSecs: 10, totalSecs: 20 });
    expect(r1.text).toBe('from-B');
    expect(run).toHaveBeenCalledTimes(2);

    // Second call within 10m: B runs first and A is not tried.
    run.mockClear();
    const r2 = await runWithFallbacks(entries, run, { logTag: 'sidecar btw', attemptSecs: 10, totalSecs: 20 });
    expect(r2.text).toBe('from-B');
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0].label).toBe('B');
    expect(warn.mock.calls.some((c) => String(c[0]).includes('A cooling down, trying it last'))).toBe(true);

    // After 10 minutes, A is tried first again.
    vi.advanceTimersByTime(RATE_LIMIT_COOLDOWN_MS + 1);
    run.mockClear();
    run.mockImplementation(async (entry: { label: string }) => `ok-${entry.label}`);
    const r3 = await runWithFallbacks(entries, run, { logTag: 'sidecar btw', attemptSecs: 10, totalSecs: 20 });
    expect(r3.text).toBe('ok-A');
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0].label).toBe('A');
  });

  it('still tries all targets in original order when all are cooling down', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const entries = [
      { label: 'A', cooldownKey: 'k:A' },
      { label: 'B', cooldownKey: 'k:B' },
    ];
    await expect(runWithFallbacks(
      entries,
      async () => { throw new ModelCallError('429', 'rate_limit', 429); },
      { logTag: 't', attemptSecs: 10, totalSecs: 20 },
    )).rejects.toThrow();

    const order: string[] = [];
    const res = await runWithFallbacks(
      entries,
      async (entry) => {
        order.push(entry.label);
        if (entry.label === 'A') throw new ModelCallError('429', 'rate_limit', 429);
        return 'ok-B';
      },
      { logTag: 't', attemptSecs: 10, totalSecs: 20 },
    );
    expect(res.text).toBe('ok-B');
    expect(order).toEqual(['A', 'B']);
  });

  it('falls back to a cooled target if the warm fallback fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const entries = [
      { label: 'A', cooldownKey: 'k:A' },
      { label: 'B', cooldownKey: 'k:B' },
    ];
    await runWithFallbacks(
      entries,
      async (entry) => {
        if (entry.label === 'A') throw new ModelCallError('429', 'rate_limit', 429);
        return 'ok-B';
      },
      { logTag: 't', attemptSecs: 10, totalSecs: 20 },
    );

    const order: string[] = [];
    const res = await runWithFallbacks(
      entries,
      async (entry) => {
        order.push(entry.label);
        if (entry.label === 'B') throw new Error('B broke');
        return 'recovered-A';
      },
      { logTag: 't', attemptSecs: 10, totalSecs: 20 },
    );
    expect(res.text).toBe('recovered-A');
    expect(order).toEqual(['B', 'A']);
  });

  it('does not start a cooldown on timeout or server failure', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const entries = [
      { label: 'A', cooldownKey: 'k:A' },
      { label: 'B', cooldownKey: 'k:B' },
    ];
    await runWithFallbacks(
      entries,
      async (entry) => {
        if (entry.label === 'A') throw new ModelCallError('timed out', 'timeout');
        return 'ok-B';
      },
      { logTag: 't', attemptSecs: 10, totalSecs: 20 },
    );
    await runWithFallbacks(
      entries,
      async (entry) => {
        if (entry.label === 'A') throw new ModelCallError('500', 'server', 500);
        return 'ok-B';
      },
      { logTag: 't', attemptSecs: 10, totalSecs: 20 },
    );

    const order: string[] = [];
    await runWithFallbacks(
      entries,
      async (entry) => {
        order.push(entry.label);
        return 'ok-A';
      },
      { logTag: 't', attemptSecs: 10, totalSecs: 20 },
    );
    expect(order).toEqual(['A']);
  });

  it('usageLimited targets are moved to the end (non-blocking)', async () => {
    const run = vi.fn(async (entry: { label: string }) => `from-${entry.label}`);
    const result = await runWithFallbacks(
      [
        { label: 'A', usageLimited: true },
        { label: 'B', usageLimited: false },
      ],
      run,
      { logTag: 't', attemptSecs: 10, totalSecs: 20 },
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.entry.label).toBe('B');
    expect(result.text).toBe('from-B');
  });
});

describe('httpFailureKind', () => {
  it('maps HTTP 400 Z.AI quota codes and balance messages to rate_limit', () => {
    expect(httpFailureKind(400, '1113', 'Insufficient balance or no resource package')).toBe('rate_limit');
    expect(httpFailureKind(400, '1308', 'Usage limit reached')).toBe('rate_limit');
    expect(httpFailureKind(400, undefined, 'too many requests')).toBe('rate_limit');
    expect(httpFailureKind(400, 'invalid_request', 'bad json')).toBe('bad_request');
    expect(httpFailureKind(400, 'content_filter', 'blocked')).toBe('refusal');
  });

  it('avoids false positives on token counts, 401/404 billing text, and content_filter refusals', () => {
    expect(httpFailureKind(400, 'context_length_exceeded', 'you requested 1308 tokens')).toBe('bad_request');
    expect(httpFailureKind(401, undefined, 'Incorrect key, check your plan and billing')).toBe('auth');
    expect(httpFailureKind(404, undefined, 'model not found; see billing page')).toBe('not_found');
    expect(httpFailureKind(400, 'content_filter', 'quota exceeded in safety check')).toBe('refusal');
  });
});
