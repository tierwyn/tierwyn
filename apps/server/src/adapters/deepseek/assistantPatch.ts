/** dsh rows always switched off for an isolated Assistant session. */
export const ASSISTANT_DISABLED_ROWS: readonly string[] = [
  'tool-plugin-manager',
  'plugin-manager',
  'plugin-recommendations',
  'creation-recommendations',
  'tool-cordis',
  'schedule',
  'tool-schedule',
  'mcp-manager',
  'session-log-deepseek',
  'plugin-package-inventory-deepseek',
  'session-telemetry-otel',
];

/** Known `tool-*` rows allowed to remain enabled when not in the disabled set. */
export const ASSISTANT_KNOWN_TOOL_ROWS: ReadonlySet<string> = new Set([
  'tool-bash',
  'tool-pwsh',
  'tool-jobs',
  'tool-fs',
  'tool-fs-search',
  'tool-skill',
  'tool-agent-team',
  'tool-subagent-control',
  'tool-subagent',
  'tool-subagent-fork',
  'tool-workflow',
  'tool-result-pruner',
  'tool-todo',
  'tool-goal',
  'tool-document',
  'tool-ask-user',
  'tool-registry-native',
  'tool-registry-ptc',
]);

export function assistantDisabledRows(superLockdown: boolean): string[] {
  return superLockdown
    ? [...ASSISTANT_DISABLED_ROWS, 'tool-web']
    : [...ASSISTANT_DISABLED_ROWS];
}

/** `--patch` YAML locking down an isolated Assistant dsh session. */
export function buildAssistantPatch(superLockdown: boolean): string {
  return [
    ...assistantDisabledRows(superLockdown).flatMap((id) => [`- id: ${id}`, '  disabled: true']),
    '',
  ].join('\n');
}

function parseRows(dumpedConfig: string): Map<string, string[]> {
  const byId = new Map<string, string[]>();
  for (const block of dumpedConfig.split(/^(?=- id: )/m)) {
    const firstLine = block.split('\n', 1)[0]?.trim() ?? '';
    if (!firstLine.startsWith('- id: ')) continue;
    const id = firstLine.slice('- id: '.length).trim();
    const list = byId.get(id) ?? [];
    list.push(block);
    byId.set(id, list);
  }
  return byId;
}

function isDisabled(block: string): boolean {
  return /^ {2}disabled: true\s*$/m.test(block);
}

/**
 * True when `dsh --dump-config` output proves every required lockdown row is
 * present exactly once with `disabled: true`, AND every enabled `tool-*` row
 * is in the known allow-list (catching renamed or newly added tools).
 */
export function assistantPatchApplied(dumpedConfig: string, superLockdown: boolean): boolean {
  if (!dumpedConfig.trim()) return false;
  const rows = parseRows(dumpedConfig);
  const mustDisable = assistantDisabledRows(superLockdown);

  for (const id of mustDisable) {
    const hits = rows.get(id);
    if (!hits || hits.length !== 1 || !isDisabled(hits[0]!)) return false;
  }

  for (const [id, hits] of rows) {
    if (!id.startsWith('tool-')) continue;
    if (mustDisable.includes(id)) continue;
    for (const block of hits) {
      if (isDisabled(block)) continue;
      if (id === 'tool-web' && !superLockdown) continue;
      if (!ASSISTANT_KNOWN_TOOL_ROWS.has(id)) return false;
    }
  }

  return true;
}
