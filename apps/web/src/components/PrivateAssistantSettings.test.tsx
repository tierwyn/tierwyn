import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  PrivateAssistantSettings,
  normalizeAssistantDto,
  normalizeAssistantGlobal,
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
