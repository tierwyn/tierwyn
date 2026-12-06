import type { PromptEvent } from '@tierwyn/shared';

export function promptOriginLabel(payload: PromptEvent['payload']): string | null {
  if (payload.superRequest?.superName) {
    return `requested by ${payload.superRequest.superName}`;
  }
  return null;
}
