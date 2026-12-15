import type { AgentStatus, Conversation, Project } from '@tierwyn/shared';
import { effectiveLiveStatus } from './statusDot.js';

export type WaitingConversation = { id: string; title: string; projectName: string };

/**
 * Normal project conversations currently `waiting` on the operator (question,
 * permission card, …). Same status source as the sidebar "needs you" pill.
 * Super / isolated projects are absent from the directory (GET /projects omits them).
 */
export function waitingConversations(
  dir: { projects: Project[]; conversations: Record<string, Conversation[]> },
  statuses: Record<string, AgentStatus>,
  wsObserved?: ReadonlySet<string>,
): WaitingConversation[] {
  const out: WaitingConversation[] = [];
  for (const p of dir.projects) {
    for (const c of dir.conversations[p.id] ?? []) {
      if (c.archived) continue;
      if (effectiveLiveStatus(c.id, statuses, c, wsObserved) === 'waiting') {
        out.push({ id: c.id, title: c.title, projectName: p.name });
      }
    }
  }
  return out;
}
