import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { api } from './api.js';

describe('api.conversationContextUsage', () => {
  const originalFetch = globalThis.fetch;
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = originalFetch; });

  it('GETs /conversations/:id/context-usage with credentials and returns the breakdown itself', async () => {
    const breakdown = {
      categories: [{ name: 'Messages', tokens: 48_000 }],
      totalTokens: 48_000,
      contextWindow: 200_000,
    };
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => breakdown });

    expect(await api.conversationContextUsage('conv-1')).toEqual(breakdown);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/conversations/conv-1/context-usage');
    expect(init).toMatchObject({ credentials: 'include' });
  });
});
