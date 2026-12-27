import { describe, expect, it } from 'vitest';
import { nextDraft, rulesEqual } from './LocalRulesEditor.js';

const nas = { dest: 'nas.lan', ports: '80,443' };
const cam = { dest: '192.168.1.9', ports: '8080', label: 'Cam' };

describe('LocalRulesEditor draft', () => {
  it('counts a saved draft as clean once the server has tidied it', () => {
    expect(rulesEqual([{ dest: ' NAS.lan ', ports: '80, 443', label: '' }, cam], [cam, nas])).toBe(true);
    expect(rulesEqual([nas], [cam])).toBe(false);
    expect(rulesEqual([nas, { dest: '', ports: '80' }], [nas])).toBe(false);
  });

  it('keeps an unsaved edit across a refresh, and follows the server otherwise', () => {
    const edited = [nas, cam];
    expect(nextDraft(edited, [nas], [{ ...nas }])).toBe(edited);
    expect(nextDraft([nas], [nas], [cam])).toEqual([cam]);
    expect(nextDraft([{ ...nas, dest: ' nas.lan' }], [cam], [nas])).toEqual([nas]);
  });
});
