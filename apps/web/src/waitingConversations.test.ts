import { describe, expect, it } from 'vitest';
import type { Conversation, Project } from '@tierwyn/shared';
import { waitingConversations } from './waitingConversations.js';

describe('waitingConversations', () => {
  it('lists waiting conversations from WS map and REST fallback, skipping archived and ws-cleared', () => {
    const projects = [{ id: 'p', name: 'Proj' }] as Project[];
    const conversations = {
      p: [
        { id: 'a', title: 'A' },
        { id: 'b', title: 'B', liveStatus: 'waiting' },
        { id: 'c', title: 'C', liveStatus: 'waiting', archived: true },
        { id: 'd', title: 'D', liveStatus: 'waiting' },
        { id: 'e', title: 'E' },
      ] as Conversation[],
    };
    const res = waitingConversations(
      { projects, conversations },
      { a: 'waiting', e: 'running' },
      new Set(['d']),
    );
    expect(res).toEqual([
      { id: 'a', title: 'A', projectName: 'Proj' },
      { id: 'b', title: 'B', projectName: 'Proj' },
    ]);
  });
});
