import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PromptOptionsModal, pruneDefaultPromptOptions } from './PromptOptionsModal.js';
import { promptOptionsFor, sessionBoundOptions, SESSION_BOUND_DISABLED_REASON } from '@tierwyn/shared';

if (typeof globalThis.document === 'undefined') {
  (globalThis as any).document = {
    body: {},
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

vi.mock('react-dom', async () => {
  const actual = await vi.importActual<typeof import('react-dom')>('react-dom');
  return {
    ...actual,
    createPortal: (children: React.ReactNode) => children,
  };
});

describe('PromptOptionsModal', () => {
  const agyDescriptors = promptOptionsFor('antigravity');

  it('renders modal with pinned footer outside modal-body', () => {
    const html = renderToStaticMarkup(
      React.createElement(PromptOptionsModal, {
        agentLabel: 'Antigravity · Gemini 3.8 Flash (Medium)',
        agentType: 'antigravity',
        descriptors: agyDescriptors,
        stagedOptions: { mode: 'plan', sandbox: true },
        stagedSticky: false,
        onClose: () => {},
        onApply: () => {},
      })
    );

    expect(html).toContain('Antigravity · Gemini 3.8 Flash (Medium) Prompt Options');
    expect(html).toContain('prompt-options-modal');
    expect(html).toContain('modal-body');
    expect(html).toContain('prompt-options-footer');
    expect(html).toContain('Clear All');
    expect(html).toContain('Cancel');
    expect(html).toContain('Apply');
    expect(html).toContain('Next message only');
    expect(html).toContain('Sticky for this agent here');

    // Ensure prompt-options-footer is rendered after modal-body, not inside it
    const modalBodyEnd = html.indexOf('</div><div class="modal-footer prompt-options-footer">');
    expect(modalBodyEnd).toBeGreaterThan(-1);
  });
});

describe('PromptOptionsModal — session-bound sandbox', () => {
  const render = (turnInFlight: boolean) => renderToStaticMarkup(
    React.createElement(PromptOptionsModal, {
      agentLabel: 'Antigravity',
      agentType: 'antigravity',
      descriptors: promptOptionsFor('antigravity'),
      stagedOptions: { sandbox: true },
      turnInFlight,
      onClose: () => {},
      onApply: () => {},
    }),
  );
  const sandboxSwitch = (html: string) => html.match(/<button[^>]*aria-label="Terminal sandbox"[^>]*>/)?.[0] ?? '';

  it('disables the sandbox toggle with a reason while a turn is in flight', () => {
    const html = render(true);
    expect(sandboxSwitch(html)).toContain('disabled=""');
    expect(sandboxSwitch(html)).toContain(`title="${SESSION_BOUND_DISABLED_REASON}"`);
  });

  it('leaves the sandbox toggle editable when idle', () => {
    expect(sandboxSwitch(render(false))).not.toContain('disabled');
  });
});

describe('sessionBoundOptions', () => {
  it('keeps agy sandbox and drops one-shot keys', () => {
    expect(sessionBoundOptions('antigravity', { sandbox: true, mode: 'plan', jsonSchema: '{}' })).toEqual({ sandbox: true });
    expect(sessionBoundOptions('antigravity', { mode: 'plan' })).toEqual({});
    expect(sessionBoundOptions('cursor', { sandbox: 'enabled' })).toEqual({});
  });
});

describe('pruneDefaultPromptOptions', () => {
  const agyDescriptors = promptOptionsFor('antigravity');

  it('strips default select choices, false toggles, and blank text fields', () => {
    const defaultSelect = agyDescriptors.find((d) => d.kind === 'select');
    const defaultVal = defaultSelect?.kind === 'select' ? defaultSelect.choices[0]?.value : 'default';
    expect(
      pruneDefaultPromptOptions(agyDescriptors, {
        ...(defaultSelect ? { [defaultSelect.key]: defaultVal } : {}),
        sandbox: false,
        disableSlashCommands: false,
        jsonSchema: '   ',
      }),
    ).toEqual({});
  });

  it('preserves active non-default overrides', () => {
    expect(
      pruneDefaultPromptOptions(agyDescriptors, {
        mode: 'plan',
        sandbox: true,
        disableSlashCommands: false,
        jsonSchema: '{"type":"object"}',
      }),
    ).toEqual({
      mode: 'plan',
      sandbox: true,
      jsonSchema: '{"type":"object"}',
    });
  });
});
