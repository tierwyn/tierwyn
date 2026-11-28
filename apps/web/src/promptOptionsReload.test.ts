import { describe, expect, it } from 'vitest';
import { shouldReloadPromptOptions } from './promptOptionsReload.js';

describe('shouldReloadPromptOptions', () => {
  it('is false when conversation and agent are unchanged', () => {
    expect(shouldReloadPromptOptions({ cid: 'c1', agentType: 'codex' }, { cid: 'c1', agentType: 'codex' })).toBe(false);
  });
  it('is true when the agent changes', () => {
    expect(shouldReloadPromptOptions({ cid: 'c1', agentType: 'codex' }, { cid: 'c1', agentType: 'pi' })).toBe(true);
  });
  it('is true when the conversation changes', () => {
    expect(shouldReloadPromptOptions({ cid: 'c1', agentType: 'codex' }, { cid: 'c2', agentType: 'codex' })).toBe(true);
  });
});
