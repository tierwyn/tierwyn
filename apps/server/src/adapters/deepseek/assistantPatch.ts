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

/** Known rows that carry a tool package and may stay enabled when not in the disabled set. */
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
  'timeout-policy',
  'workspace-dependencies',
  'present',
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

interface Row { id?: string; name?: string; disabled: boolean }

/** Every list entry in the dump, at any depth: a group row nests its own rows, and a row may have no id. */
function parseRows(dumpedConfig: string): Row[] {
  const lines = dumpedConfig.split('\n');
  return lines.flatMap((line, i) => {
    const pad = /^( *)- /.exec(line)?.[1];
    if (pad === undefined) return [];
    let end = i + 1;
    while (end < lines.length && (lines[end]!.trim() === '' || lines[end]!.startsWith(`${pad}  `))) end++;
    const keys = [line.replace('- ', '  '), ...lines.slice(i + 1, end)];
    const get = (key: string) => {
      const prefix = `${pad}  ${key}: `;
      return keys.find((l) => l.startsWith(prefix))?.slice(prefix.length).trim().replace(/^(['"])(.*)\1$/, '$2');
    };
    return [{ id: get('id'), name: get('name'), disabled: get('disabled') === 'true' }];
  });
}

/**
 * True when `dsh --dump-config` output proves every required lockdown row is
 * present exactly once with `disabled: true`, no other enabled row loads the
 * package behind one of them, AND every enabled tool row (by id or package) is
 * in the known allow-list (catching renamed or newly added tools).
 */
export function assistantPatchApplied(dumpedConfig: string, superLockdown: boolean): boolean {
  const rows = parseRows(dumpedConfig);
  const blocked: string[] = [];

  for (const id of assistantDisabledRows(superLockdown)) {
    const hits = rows.filter((r) => r.id === id);
    if (hits.length !== 1 || !hits[0]!.disabled || !hits[0]!.name) return false;
    blocked.push(hits[0]!.name.split('/').slice(0, 2).join('/')); // package without its subpath
  }

  return rows.every(({ id = '', name = '', disabled }) => {
    if (disabled) return true;
    if (blocked.some((pkg) => `${name}/`.includes(`${pkg}/`))) return false;
    if (!id.startsWith('tool-') && !name.includes('/dsh-tool-')) return true;
    return ASSISTANT_KNOWN_TOOL_ROWS.has(id) || (id === 'tool-web' && !superLockdown);
  });
}
