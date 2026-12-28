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
  // Concurrent probes share one build: each can launch every agent CLI, and "Continue with …"
  // probes all models at once.
  let inFlight: ReturnType<typeof args.buildUsage> | undefined;
  return async (agentType, model) => {
    inFlight ??= args.buildUsage().finally(() => { inFlight = undefined; });
    const body = await inFlight;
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
