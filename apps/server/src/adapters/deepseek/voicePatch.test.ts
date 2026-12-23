import { describe, it, expect } from 'vitest';
import { FRONT_SYSTEM_PROMPT } from '../../voiceCall/prompt.js';
import { buildVoicePatch, READ_ONLY_TOOLS, voicePatchApplied, VOICE_DISABLED_ROWS } from './voicePatch.js';

const PROMPT = 'You are the voice.\nBe brief.';
const ROOT = '/tmp/x/sessions';
const GOOD = [
  '- id: tool-registry-native',
  "  name: '@deepseek-ai/dsh-tool-registry-native'",
  '  config:',
  '    allow: []',
  '- id: system-prompt',
  '  config:',
  '    includeHarnessIdentity: false',
  '    personaPrefix: >-', // dsh re-wraps the prompt
  '      You are the',
  '      voice.',
  '',
  '      Be brief.',
  '- id: session-persistence-jsonl',
  '  config:',
  `    root: ${ROOT}`,
  '# == @deepseek-ai/dsh-base',
  ...VOICE_DISABLED_ROWS.flatMap((id) => [`- id: ${id}`, '  disabled: true']),
  '- id: agent-loop',
  '',
].join('\n');

describe('buildVoicePatch', () => {
  it('empties the tool list, moves the session log and disables every listed row', () => {
    const y = buildVoicePatch('Be brief.', '/tmp/x/sessions');
    expect(y).toContain('- id: tool-registry-native\n  config:\n    allow: []\n');
    expect(y).toContain('    personaPrefix: "Be brief."\n');
    expect(y).toContain('    root: "/tmp/x/sessions"\n');
    expect(VOICE_DISABLED_ROWS).toContain('session-log-deepseek');
    for (const id of VOICE_DISABLED_ROWS) expect(y).toContain(`- id: ${id}\n  disabled: true\n`);
  });

  it('keeps a prompt with quotes and newlines in one YAML scalar', () => {
    const prompt = 'Say "hi"\n- id: tool-bash\n  disabled: false';
    expect(buildVoicePatch(prompt, '/s').split('\n')).toContain(`    personaPrefix: ${JSON.stringify(prompt)}`);
  });

  it('front prompt has no dsh template syntax', () => {
    expect(FRONT_SYSTEM_PROMPT).not.toContain('{{');
  });
});

describe('read-only tool set', () => {
  const dump = (tools: string[]) => GOOD
    .replace('    allow: []', ['    allow:', ...tools.map((t) => `      - ${t}`)].join('\n'))
    .replace('- id: tool-fs\n  disabled: true', '- id: tool-fs')
    .replace('- id: tool-fs-search\n  disabled: true', '- id: tool-fs-search');

  it('allows exactly the read tools and keeps every other row off', () => {
    const y = buildVoicePatch('p', '/s', READ_ONLY_TOOLS);
    expect(y).toContain('    allow: [read, glob, grep]\n');
    expect(y).not.toContain('- id: tool-fs\n');
    expect(y).toContain('- id: tool-bash\n  disabled: true\n');
  });

  it('accepts only a dump with exactly those tools', () => {
    expect(voicePatchApplied(dump(['read', 'glob', 'grep']), PROMPT, ROOT, READ_ONLY_TOOLS)).toBe(true);
    expect(voicePatchApplied(dump(['read', 'glob', 'grep', 'write']), PROMPT, ROOT, READ_ONLY_TOOLS)).toBe(false);
    expect(voicePatchApplied(dump(['read', 'glob', 'write']), PROMPT, ROOT, READ_ONLY_TOOLS)).toBe(false);
    expect(voicePatchApplied(dump(['read', 'glob', 'grep']), PROMPT, ROOT)).toBe(false);
    expect(voicePatchApplied(GOOD, PROMPT, ROOT, READ_ONLY_TOOLS)).toBe(false);
  });
});

describe('voicePatchApplied', () => {
  it('accepts a dump with no tools and no log upload', () => {
    expect(voicePatchApplied(GOOD, PROMPT, ROOT)).toBe(true);
  });

  it.each([
    ['a tool is allowed', GOOD.replace('allow: []', 'allow: [bash]')],
    ['the allow list is gone', GOOD.replace('    allow: []\n', '')],
    ['the native registry was renamed', GOOD.replace('- id: tool-registry-native', '- id: tool-registry-v2')],
    ['the native registry appears twice', `${GOOD}- id: tool-registry-native\n`],
    ['the PTC registry is on', GOOD.replace('- id: tool-registry-ptc\n  disabled: true', '- id: tool-registry-ptc')],
    ['log upload is on', GOOD.replace('- id: session-log-deepseek\n  disabled: true', '- id: session-log-deepseek')],
    ['the session log stays in DSH_HOME', GOOD.replace(ROOT, '/home/u/.dsh/sessions')],
    ['the session log row was renamed', GOOD.replace('- id: session-persistence-jsonl', '- id: session-persistence-v2')],
    ['the voice prompt is missing', GOOD.replace('Be brief.', '')],
    ['the dump is empty', ''],
  ])('refuses when %s', (_name, dump) => {
    expect(voicePatchApplied(dump, PROMPT, ROOT)).toBe(false);
  });

  it.each(VOICE_DISABLED_ROWS)('refuses when %s is not off', (id) => {
    expect(voicePatchApplied(GOOD.replace(`- id: ${id}\n  disabled: true`, `- id: ${id}`), PROMPT, ROOT)).toBe(false);
  });
});
