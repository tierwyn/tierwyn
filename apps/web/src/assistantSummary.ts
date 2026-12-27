import type { AssistantDto } from '@tierwyn/shared';

export interface AssistantProfileSummaryInput {
  plugins?: string[];
}

const WEB_PLUGINS = new Set(['firecrawl']);

export function summariseReach(
  assistant: AssistantDto,
  profile: AssistantProfileSummaryInput | undefined,
  adapterLabel: string,
): string[] {
  const lines: string[] = [
    `Talk to ${adapterLabel || 'Assistant'}`,
    'Read/write its own folder',
  ];

  const extras: string[] = [];

  if (assistant.isolation.network.public) {
    extras.push('Browse the public internet (ports 80/443)');
  }

  if (assistant.isolation.network.private && assistant.isolation.network.localRules.length > 0) {
    const count = assistant.isolation.network.localRules.length;
    extras.push(`Reach ${count} local network ${count === 1 ? 'rule' : 'rules'}`);
  }

  const sites = assistant.isolation.network.allowHosts ?? [];
  if (sites.length > 0) {
    extras.push(`Reach ${sites.join(', ')}`);
  }

  for (const grant of assistant.grants) {
    extras.push(`Read ${grant.targetName} (read-only)`);
  }

  for (const plugin of profile?.plugins ?? []) {
    if (WEB_PLUGINS.has(plugin)) {
      extras.push(`Use ${plugin} (⚠ reaches the web)`);
    } else {
      extras.push(`Use ${plugin}`);
    }
  }

  if (extras.length === 0) {
    lines.push('Nothing else');
  } else {
    lines.push(...extras);
  }

  return lines;
}
