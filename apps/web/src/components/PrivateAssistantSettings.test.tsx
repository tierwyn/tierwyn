import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  PrivateAssistantSettings,
  normalizeAssistantDto,
  normalizeAssistantGlobal,
  stopSandbox,
} from './PrivateAssistantSettings.js';

describe('PrivateAssistantSettings', () => {
  it('renders empty state and Global Controls with zero assistants', () => {
    const html = renderToStaticMarkup(<PrivateAssistantSettings projects={[]} />);
    expect(html).toContain('No Assistants yet. Use the + button in the Assistants sidebar group to create one.');
    expect(html).toContain('All Assistants');
    expect(html).toContain('Global Controls');
    expect(html).toContain('Global kill switch');
    expect(html).toContain('Allow bypass-only adapters');
  });

  it('normalizes missing or partial global settings without throwing', () => {
    expect(normalizeAssistantGlobal(undefined)).toEqual({
      killSwitch: false,
      allowBypassOnly: true,
    });
    expect(normalizeAssistantGlobal({ killSwitch: true })).toEqual({
      killSwitch: true,
      allowBypassOnly: true,
    });
    expect(
      normalizeAssistantGlobal(null, { killSwitch: true, allowBypassOnly: false }),
    ).toEqual({
      killSwitch: true,
      allowBypassOnly: false,
    });
  });

  it('normalizes malformed assistant rows with missing isolation or grants', () => {
    const dto = normalizeAssistantDto({ id: 'asst-1' });
    expect(dto.id).toBe('asst-1');
    expect(dto.name).toBe('asst-1');
    expect(dto.conversationId).toBeNull();
    expect(dto.enabled).toBe(true);
    expect(dto.grants).toEqual([]);
    expect(dto.isolation.network).toEqual({
      public: false,
      private: false,
      localRules: [],
      allowHosts: [],
    });
    expect(dto.isolation.masks).toEqual([]);
    expect(dto.isolation.idleResetMinutes).toBe(60);
  });
});

describe('stopSandbox', () => {
  afterEach(() => vi.unstubAllGlobals());
  const reply = (status: number, body: unknown) => {
    const fetch = vi.fn(async (_url: string, _init: { body: string }) => new Response(JSON.stringify(body), { status }));
    vi.stubGlobal('fetch', fetch);
    return fetch;
  };

  it('asks for confirmation when a turn started after the page loaded', async () => {
    reply(400, { error: 'confirm_required', code: 'confirm_required' });
    expect(await stopSandbox('a', false)).toBe('needs_confirm');
  });

  it('sends the confirmation, and still reports other failures', async () => {
    const fetch = reply(200, {});
    expect(await stopSandbox('a', true)).toBe('stopped');
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ confirm: true });
    reply(404, { error: 'not_found', code: 'not_found' });
    await expect(stopSandbox('a', false)).rejects.toThrow('not_found');
  });
});
