import { describe, it, expect } from 'vitest';
import {
  ASSISTANT_DISABLED_ROWS,
  ASSISTANT_KNOWN_TOOL_ROWS,
  assistantDisabledRows,
  assistantPatchApplied,
  buildAssistantPatch,
} from './assistantPatch.js';

function makeDump(
  disabled: readonly string[],
  enabledTools: readonly string[] = [...ASSISTANT_KNOWN_TOOL_ROWS],
  extraRows: readonly string[] = [],
): string {
  const parts: string[] = [];
  for (const id of disabled) {
    parts.push(`- id: ${id}\n  name: '@deepseek-ai/dsh-${id}'\n  disabled: true`);
  }
  for (const id of enabledTools) {
    parts.push(`- id: ${id}\n  name: '@deepseek-ai/dsh-${id}'\n  config: {}`);
  }
  for (const raw of extraRows) {
    parts.push(raw);
  }
  return parts.join('\n') + '\n';
}

describe('assistantPatch', () => {
  it('disables tool-web when superLockdown is true (Public off)', () => {
    expect(assistantDisabledRows(true)).toContain('tool-web');
    const yaml = buildAssistantPatch(true);
    expect(yaml).toContain('- id: tool-web\n  disabled: true');
    for (const id of ASSISTANT_DISABLED_ROWS) {
      expect(yaml).toContain(`- id: ${id}\n  disabled: true`);
    }
  });

  it('keeps tool-web enabled when superLockdown is false (Public on)', () => {
    expect(assistantDisabledRows(false)).not.toContain('tool-web');
    const yaml = buildAssistantPatch(false);
    expect(yaml).not.toContain('tool-web');
    const dump = makeDump(ASSISTANT_DISABLED_ROWS, [...ASSISTANT_KNOWN_TOOL_ROWS, 'tool-web']);
    expect(assistantPatchApplied(dump, false)).toBe(true);
  });

  it('accepts a valid locked-down dump with superLockdown true', () => {
    const dump = makeDump(assistantDisabledRows(true));
    expect(assistantPatchApplied(dump, true)).toBe(true);
  });

  it('rejects a missing disabled row', () => {
    const missing = assistantDisabledRows(true).slice(1);
    expect(assistantPatchApplied(makeDump(missing), true)).toBe(false);
  });

  it('rejects a duplicate disabled row', () => {
    const rows = assistantDisabledRows(true);
    const dump = makeDump(rows, [...ASSISTANT_KNOWN_TOOL_ROWS], [
      "- id: tool-cordis\n  name: '@deepseek-ai/dsh-tool-cordis'\n  disabled: true",
    ]);
    expect(assistantPatchApplied(dump, true)).toBe(false);
  });

  it('rejects a required row that is still enabled', () => {
    const rows = assistantDisabledRows(true).filter((id) => id !== 'tool-web');
    const dump = makeDump(rows, [...ASSISTANT_KNOWN_TOOL_ROWS, 'tool-web']);
    expect(assistantPatchApplied(dump, true)).toBe(false);
  });

  it('rejects an unknown enabled tool-* row', () => {
    const dump = makeDump(assistantDisabledRows(true), [...ASSISTANT_KNOWN_TOOL_ROWS, 'tool-new-mystery']);
    expect(assistantPatchApplied(dump, true)).toBe(false);
  });

  it.each([
    ['another id', "- id: zz-web\n  name: '@deepseek-ai/dsh-tool-web'"],
    ['no id', "- name: '@deepseek-ai/dsh-tool-web'"],
    ['a known id', "- name: '@deepseek-ai/dsh-tool-web'\n  id: tool-bash"],
    ['a group', "- id: grp\n  name: group\n  config:\n    - id: zz\n      name: '@deepseek-ai/dsh-tool-web'"],
    ['a file path', '- id: zz\n  name: /opt/node_modules/@deepseek-ai/dsh-tool-web/lib/index.js'],
    ['a subpath', "- id: zz\n  name: '@deepseek-ai/dsh-plugin-manager/tools'"],
    ['a conditional switch', "- id: zz\n  name: '@deepseek-ai/dsh-tool-web'\n  disabled: !!js false"],
    ['an unknown tool package', "- id: zz\n  name: '@deepseek-ai/dsh-tool-mystery'"],
  ])('rejects a disabled package loaded again through %s', (_how, row) => {
    // The real plugin manager's tool row lives in a subpath of the manager's package.
    const dump = makeDump(assistantDisabledRows(true), undefined, [row])
      .replace('dsh-tool-plugin-manager', 'dsh-plugin-manager/tools');
    expect(assistantPatchApplied(dump, true)).toBe(false);
  });

  it('ignores disabled extra rows, and rejects a dump without package names', () => {
    const extra = "- id: zz\n  name: '@deepseek-ai/dsh-tool-web'\n  inject:\n    - x\n  disabled: true";
    expect(assistantPatchApplied(makeDump(assistantDisabledRows(true), undefined, [extra]), true)).toBe(true);
    expect(assistantPatchApplied(makeDump(assistantDisabledRows(true)).replace(/^ {2}name: .*\n/gm, ''), true)).toBe(false);
  });
});
