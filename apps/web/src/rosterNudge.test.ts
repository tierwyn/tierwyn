import { describe, it, expect } from 'vitest';
import { shouldNudgeRoster } from './rosterNudge.js';

describe('shouldNudgeRoster', () => {
  it('prompts when templates exist, none is selected, and not a bot project', () => {
    expect(shouldNudgeRoster({
      templateCount: 2,
      selectedTemplate: '',
      isBotProject: false,
    })).toBe(true);
  });

  it('does not prompt when no templates exist', () => {
    expect(shouldNudgeRoster({
      templateCount: 0,
      selectedTemplate: '',
      isBotProject: false,
    })).toBe(false);
  });

  it('does not prompt when a template is already selected', () => {
    expect(shouldNudgeRoster({
      templateCount: 2,
      selectedTemplate: 'default-team',
      isBotProject: false,
    })).toBe(false);
  });

  it('does not prompt for bot projects', () => {
    expect(shouldNudgeRoster({
      templateCount: 2,
      selectedTemplate: '',
      isBotProject: true,
    })).toBe(false);
  });
});
