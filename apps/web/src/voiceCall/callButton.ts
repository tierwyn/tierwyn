/** What the composer's Call button does. The call may live in a chat that is not on screen. */

export function callButtonAction(i: { hereLive: boolean; starting: boolean }): 'hangup' | 'start' {
  return i.hereLive || i.starting ? 'hangup' : 'start';
}

/** One live call at a time: starting in another chat asks before ending the current one. */
export function resolveStart(i: {
  active: boolean;
  callConversationId: string | null;
  conversationId: string | undefined;
  confirm: () => boolean;
}): 'start' | 'replace' | 'ignore' {
  if (!i.active) return 'start';
  if (!i.callConversationId || !i.conversationId || i.callConversationId === i.conversationId) return 'ignore';
  return i.confirm() ? 'replace' : 'ignore';
}
