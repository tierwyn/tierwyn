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
    parts.push(`- id: ${id}\n  disabled: true`);
  }
  for (const id of enabledTools) {
    parts.push(`- id: ${id}\n  config: {}`);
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
      '- id: tool-cordis\n  disabled: true',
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
});
