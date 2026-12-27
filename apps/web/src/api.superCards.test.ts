import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { approveSuperCard, patchWorkRequest } from './api.js';

describe('approveSuperCard', () => {
  const originalFetch = globalThis.fetch;
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('POSTs to /super/cards/:id/approve (not /api/super/...) with credentials included', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ card: { id: 'card/1' }, results: [] }),
    });

    const res = await approveSuperCard('card/1', 3);
    expect(res).toEqual({ card: { id: 'card/1' }, results: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/super/cards/card%2F1/approve');
    expect(url.startsWith('/api/')).toBe(false);
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('include');
    expect(JSON.parse(String(init.body))).toEqual({ revision: 3 });
  });

  it('attaches status and decision on 409 conflict responses', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ decision: 'card_expired' }),
    });

    let caught: (Error & { status?: number; decision?: string }) | undefined;
    try {
      await approveSuperCard('card-409', 3);
    } catch (err) {
      caught = err as Error & { status?: number; decision?: string };
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toBe('card_expired');
    expect(caught?.status).toBe(409);
    expect(caught?.decision).toBe('card_expired');
  });
});

describe('patchWorkRequest', () => {
  const originalFetch = globalThis.fetch;
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('keeps null templateName and designation in the JSON body', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ request: { id: 'wr-1' } }),
    });

    await patchWorkRequest('wr-1', { revision: 3, templateName: null, designation: null, delegation: false });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/super/work-requests/wr-1');
    expect(init.method).toBe('PATCH');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toEqual({ revision: 3, templateName: null, designation: null, delegation: false });
  });
});
