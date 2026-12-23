import type { AgentUsageAgentView, UsageProviderCard } from '@tierwyn/shared';
import {
  findBuiltinUsageCard,
  findUsageProvider,
  type UsageCardInput,
} from './schedules/usageLimitWatcher.js';

/**
 * Shared usage-card lookup used by the usage-limit watcher and pre-start
 * fallback selection. One implementation: provider profiles first, then a
 * builtin card, else a synthetic error card (classified as unclassified).
 */
export function createUsageCardProbe(args: {
  buildUsage: () => Promise<{ providers: UsageProviderCard[]; builtins: AgentUsageAgentView[] }>;
}): (agentType: string, model: string) => Promise<UsageCardInput> {
  return async (agentType, model) => {
    const body = await args.buildUsage();
    return (
      findUsageProvider(body.providers, agentType, model) ??
      findBuiltinUsageCard(body.builtins, agentType, model) ?? {
        id: agentType,
        label: agentType,
        error: `no usage card for ${agentType}:${model}`,
      }
    );
  };
}
