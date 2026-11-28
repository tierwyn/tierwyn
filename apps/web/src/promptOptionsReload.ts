export interface PromptOptionsKey { cid?: string; agentType?: string }

/** Reload staged options only when the conversation or agent changes (not on label/catalogue churn). */
export function shouldReloadPromptOptions(prev: PromptOptionsKey, next: PromptOptionsKey): boolean {
  return prev.cid !== next.cid || prev.agentType !== next.agentType;
}
