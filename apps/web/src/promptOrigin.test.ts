import { describe, it, expect } from 'vitest';
import type { PromptEvent } from '@tierwyn/shared';
import { promptOriginLabel } from './promptOrigin.js';

describe('promptOriginLabel', () => {
  it('returns requested by <superName> when superRequest is present', () => {
    const payload: PromptEvent['payload'] = {
      text: 'Do the thing',
      superRequest: {
        workRequestId: 'wr-1',
        superId: 'sup-1',
        superName: 'Ops',
      },
    };
    expect(promptOriginLabel(payload)).toBe('requested by Ops');
  });

  it('returns null when only schedule is present', () => {
    const payload: PromptEvent['payload'] = {
      text: 'Scheduled run',
      schedule: {
        jobId: 'job-1',
        jobName: 'Daily check',
        runId: 'run-1',
      },
    };
    expect(promptOriginLabel(payload)).toBeNull();
  });

  it('returns null when neither is present', () => {
    const payload: PromptEvent['payload'] = {
      text: 'Hello',
    };
    expect(promptOriginLabel(payload)).toBeNull();
  });
});
