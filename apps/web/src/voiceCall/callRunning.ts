import type { AgentStatus } from '@tierwyn/shared';

export interface CallRunningInput {
  callConversationId: string;
  conversationStatuses?: Record<string, AgentStatus>;
  activeConversationIds?: string[];
  conversationId: string | undefined;
  agentStatus: AgentStatus;
}

/**
 * Is the call's conversation mid-turn? Prefer per-conversation turn status:
 * activeConversationIds means "a server session exists" and stays set for
 * hold-open adapters after `done`, which would suppress the end-of-turn report.
 */
export function isCallRunning(i: CallRunningInput): boolean {
  if (i.conversationStatuses) {
    const st = i.conversationStatuses[i.callConversationId];
    return st === 'running' || st === 'waiting';
  }
  if (i.activeConversationIds) return i.activeConversationIds.includes(i.callConversationId);
  return i.conversationId === i.callConversationId && i.agentStatus === 'running';
}
