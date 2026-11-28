import { mapAgyAcpUpdate, type AgyAcpUsage } from '../antigravity/acpMapping.js';
import type { PartialEvent } from '../antigravity/mapping.js';

export type CopilotAcpUsage = AgyAcpUsage;

/** Map a `copilot --acp` `session/update` into event partials (+ live usage).
 *  Same ACP shape as agy; reasoning chunks are dropped to keep transcripts terse. */
export function mapCopilotAcpUpdate(
  params: Record<string, unknown>,
): { events: PartialEvent[]; usage?: CopilotAcpUsage } {
  const update = (params.update ?? params) as Record<string, unknown>;
  if (update.sessionUpdate === 'agent_thought_chunk') return { events: [] };
  return mapAgyAcpUpdate(params);
}
