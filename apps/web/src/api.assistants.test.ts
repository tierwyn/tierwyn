import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ASSISTANT_TRIFECTA_CONFIRM } from '@tierwyn/shared';
import {
  archiveAssistant,
  createAssistant,
  getAssistantAdapters,
  getAssistantGlobalSettings,
  getAssistantUsage,
  getConversationSandbox,
  patchAssistant,
  putAssistantGrants,
  restartAssistantSandbox,
  saveAssistantGlobalSettings,
  testAssistantNetwork,
} from './api.js';

const originalFetch = globalThis.fetch;

function jsonOk(body: unknown, status = 200) {
  return {
    ok: true,
    status,
    json: async () => body,
  };
}

describe('assistants API client vs server DTOs', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('GET /assistants/adapters returns { supported, unsupported } (C-1)', async () => {
    const payload = {
      supported: [{ agentType: 'pi', label: 'Pi', ready: true }],
      unsupported: [{ agentType: 'antigravity', reason: "Keyring login can't run sandboxed" }],
    };
    fetchMock.mockResolvedValue(jsonOk(payload));
    const res = await getAssistantAdapters();
    expect(res.supported).toEqual(payload.supported);
    expect(res.unsupported).toEqual(payload.unsupported);
    expect((res as { adapters?: unknown }).adapters).toBeUndefined();
    expect(fetchMock.mock.calls[0][0]).toBe('/assistants/adapters');
  });

  it('POST /assistants sends confirm (not trifectaConfirm) and returns bare AssistantDto (C-2, C-5)', async () => {
    const dto = {
      id: 'asst-1',
      name: 'Research',
      rootPath: '/data/isolated/asst-1',
      archived: false,
      isolation: {
        network: { public: false, private: false, localRules: [] },
        masks: [],
        defaultProfileId: 'minimal',
      },
      grants: [],
      conversationCount: 0,
      status: 'ready',
    };
    fetchMock.mockResolvedValue(jsonOk(dto, 201));
    const res = await createAssistant({
      name: 'Research',
      isolation: {
        network: { public: false, private: false, localRules: [] },
        masks: [],
        defaultProfileId: 'minimal',
      },
      confirm: ASSISTANT_TRIFECTA_CONFIRM,
    });
    expect(res.id).toBe('asst-1');
    expect(res.name).toBe('Research');
    expect((res as { assistant?: unknown }).assistant).toBeUndefined();
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(String(init.body));
    expect(body.confirm).toBe(ASSISTANT_TRIFECTA_CONFIRM);
    expect(body.trifectaConfirm).toBeUndefined();
    expect(body.grants).toBeUndefined();
    expect(body.isolation.defaultProfileId).toBe('minimal');
  });

  it('PATCH /assistants/:id sends confirm and returns bare AssistantDto (C-5)', async () => {
    const dto = { id: 'asst-1', name: 'Research', isolation: { network: { public: true } } };
    fetchMock.mockResolvedValue(jsonOk(dto));
    const res = await patchAssistant('asst-1', {
      isolation: { network: { public: true, private: false, localRules: [] }, masks: [] },
      confirm: ASSISTANT_TRIFECTA_CONFIRM,
    });
    expect(res.id).toBe('asst-1');
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(body.confirm).toBe(ASSISTANT_TRIFECTA_CONFIRM);
    expect(body.trifectaConfirm).toBeUndefined();
  });

  it('PUT /assistants/:id/grants sends { targetProjectIds, confirm } (C-4, C-5)', async () => {
    fetchMock.mockResolvedValue(jsonOk([{ id: 'g1', targetProjectId: 'p1', targetName: 'Notes', createdAt: 1 }]));
    const grants = await putAssistantGrants('asst-1', {
      targetProjectIds: ['p1', 'p2'],
      confirm: ASSISTANT_TRIFECTA_CONFIRM,
    });
    expect(grants[0].targetProjectId).toBe('p1');
    expect(fetchMock.mock.calls[0][0]).toBe('/assistants/asst-1/grants');
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe('PUT');
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({
      targetProjectIds: ['p1', 'p2'],
      confirm: ASSISTANT_TRIFECTA_CONFIRM,
    });
  });

  it('POST /assistants/:id/network/test sends { host, port } and returns { allow, ip, rule, reason } (C-6)', async () => {
    fetchMock.mockResolvedValue(jsonOk({ allow: true, ip: '192.168.1.50', rule: 0 }));
    const res = await testAssistantNetwork('asst-1', { host: '192.168.1.50', port: 8080 });
    expect(res).toEqual({ allow: true, ip: '192.168.1.50', rule: 0 });
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(body).toEqual({ host: '192.168.1.50', port: 8080 });
    expect(body.url).toBeUndefined();
  });

  it('GET/POST /settings/assistants use { global, sandboxReady } (C-7)', async () => {
    const payload = { global: { killSwitch: false, allowBypassOnly: true }, sandboxReady: { ok: true } };
    fetchMock.mockResolvedValue(jsonOk(payload));
    const got = await getAssistantGlobalSettings();
    expect(got.global.allowBypassOnly).toBe(true);
    expect(got.sandboxReady.ok).toBe(true);
    expect((got as { settings?: unknown }).settings).toBeUndefined();

    fetchMock.mockResolvedValue(jsonOk({ ...payload, global: { killSwitch: true, allowBypassOnly: true } }));
    const saved = await saveAssistantGlobalSettings({ killSwitch: true });
    expect(saved.global.killSwitch).toBe(true);
    expect(saved.sandboxReady).toEqual({ ok: true });
  });

  it('GET /assistants/:id/usage returns { files, bytes } (C-7)', async () => {
    fetchMock.mockResolvedValue(jsonOk({ files: 12, bytes: 1048576 }));
    const res = await getAssistantUsage('asst-1');
    expect(res).toEqual({ files: 12, bytes: 1048576 });
    expect((res as { fileCount?: unknown }).fileCount).toBeUndefined();
  });

  it('GET /conversations/:id/sandbox types isolated files[] / tierwyn / resolved.on (C-3)', async () => {
    const payload = {
      resolved: { on: true, source: 'conversation', wanted: true },
      chain: [],
      paths: [],
      isolated: {
        files: [
          { mode: 'rw', label: 'its folder', path: '/data/isolated/asst-1' },
          { mode: 'ro', label: 'Notes', path: '/tmp/notes', maskedCount: 2 },
          { mode: 'hidden', label: 'everything else' },
        ],
        network: {
          modelHosts: ['api.anthropic.com'],
          public: false,
          private: true,
          localRules: [{ dest: '192.168.1.50', ports: '80,443' }],
          alwaysBlocked: ['loopback'],
        },
        tierwyn: {
          profileId: 'minimal',
          plugins: [],
          webPlugins: [],
          memory: true,
          delegation: null,
        },
        liveDiffers: false,
      },
    };
    fetchMock.mockResolvedValue(jsonOk(payload));
    const res = await getConversationSandbox('conv-1');
    expect(res.resolved?.on).toBe(true);
    expect(res.isolated?.files[0].path).toContain('isolated');
    expect(res.isolated?.network.modelHosts).toEqual(['api.anthropic.com']);
    expect(res.isolated?.tierwyn.profileId).toBe('minimal');
    expect((res.isolated as { folder?: unknown } | undefined)?.folder).toBeUndefined();
  });

  it('POST /assistants/:id/archive accepts { wipe: true } (N-4)', async () => {
    fetchMock.mockResolvedValue(jsonOk({ id: 'asst-1', archived: true }));
    await archiveAssistant('asst-1', { wipe: true });
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(body).toEqual({ wipe: true });
  });

  it('POST /assistants/:id/restart sends explicit live-turn confirmation', async () => {
    fetchMock.mockResolvedValue(jsonOk({ id: 'asst-1', status: 'ready' }));
    await restartAssistantSandbox('asst/1', true);
    expect(fetchMock.mock.calls[0][0]).toBe('/assistants/asst%2F1/restart');
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(body).toEqual({ confirm: true });
  });
});
