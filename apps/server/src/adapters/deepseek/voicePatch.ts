/** dsh rows switched off for a voice session. Ids are checked against dsh 0.3.0-rc.4. */
export const VOICE_DISABLED_ROWS = [
  'agent-instructions', 'tool-registry-ptc',
  'tool-plugin-manager', 'tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search', 'tool-skill',
  'tool-agent-team', 'tool-subagent-control', 'tool-subagent', 'tool-subagent-fork', 'tool-workflow',
  'tool-todo', 'tool-goal', 'tool-web', 'tool-document', 'tool-schedule', 'tool-ask-user', 'present', 'tool-cordis',
  'file-reference-local', 'deliverable-file-references', 'skill-filesystem', 'upstream-skills', 'skill-office',
  'action-cards', 'creation-recommendations', 'plugin-recommendations', 'time-context', 'plan-mode', 'mcp-manager',
  // Uploads the session log to DeepSeek / keeps readable copies under DSH_HOME.
  'session-title-llm', 'session-log-deepseek', 'session-telemetry-otel', 'session-projection-cache',
];

/** The only tools a read-only one-shot gets, and the rows that provide them. */
export const READ_ONLY_TOOLS: readonly string[] = ['read', 'glob', 'grep'];
const READ_ONLY_ROWS = new Set(['tool-fs', 'tool-fs-search']);

const disabledRows = (tools: readonly string[]): string[] =>
  tools.length ? VOICE_DISABLED_ROWS.filter((id) => !READ_ONLY_ROWS.has(id)) : VOICE_DISABLED_ROWS;

/** `--patch` YAML for a session with only `tools` (default none) that leaves nothing in the operator's DSH_HOME. */
export function buildVoicePatch(systemPrompt: string, sessionRoot: string, tools: readonly string[] = []): string {
  // JSON strings are valid YAML scalars.
  return [
    '- id: tool-registry-native',
    '  config:',
    `    allow: [${tools.join(', ')}]`,
    '- id: system-prompt',
    '  config:',
    '    includeHarnessIdentity: false',
    '    includeRuntimeContext: false',
    `    personaPrefix: ${JSON.stringify(systemPrompt)}`,
    '- id: session-persistence-jsonl',
    '  config:',
    `    root: ${JSON.stringify(sessionRoot)}`,
    ...disabledRows(tools).flatMap((id) => [`- id: ${id}`, '  disabled: true']),
    '',
  ].join('\n');
}

/**
 * True when `dsh --dump-config` output shows the patch took effect. dsh ignores
 * unknown row ids silently, so a renamed row in a later dsh must fail here
 * rather than give the voice its tools back or leave call text in DSH_HOME.
 */
export function voicePatchApplied(
  dumpedConfig: string, systemPrompt: string, sessionRoot: string, tools: readonly string[] = [],
): boolean {
  const row = (id: string): string => {
    const hits = dumpedConfig.split(/^(?=- id: )/m).filter((b) => b.split('\n', 1)[0]!.trim() === `- id: ${id}`);
    return hits.length === 1 ? hits[0]! : '';
  };
  // dsh prints an empty list inline and a filled one as a block list.
  const registry = row('tool-registry-native');
  const block = /^ {4}allow:[ \t]*\n((?: {4,}- .*(?:\n|$))+)/m.exec(registry)?.[1] ?? '';
  const allowed = [...block.matchAll(/- (.*)/g)].map((m) => m[1]!.trim());
  const toolsOk = tools.length
    ? allowed.length === tools.length && tools.every((t) => allowed.includes(t))
    : /^ {4}allow: \[\]\s*$/m.test(registry);
  return toolsOk
    && disabledRows(tools).every((id) => /^ {2}disabled: true\s*$/m.test(row(id)))
    && row('session-persistence-jsonl').split('\n').some((l) => l.replace(/['"]/g, '').trimEnd() === `    root: ${sessionRoot}`)
    // dsh re-wraps the prompt, so compare it without whitespace.
    && row('system-prompt').replace(/\s+/g, '').includes(systemPrompt.replace(/\s+/g, ''));
}
