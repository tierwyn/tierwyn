import { describe, it, expect } from 'vitest';
import { FRONT_SYSTEM_PROMPT } from '../../voiceCall/prompt.js';
import { buildVoicePatch, voicePatchApplied, VOICE_DISABLED_ROWS } from './voicePatch.js';

const GOOD = [
  '- id: tool-registry-native',
  "  name: '@deepseek-ai/dsh-tool-registry-native'",
  '  config:',
  '    allow: []',
  '- id: tool-registry-ptc',
  '  disabled: true',
  '# == @deepseek-ai/dsh-base',
  '- id: session-log-deepseek',
  '  disabled: true',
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

describe('voicePatchApplied', () => {
  it('accepts a dump with no tools and no log upload', () => {
    expect(voicePatchApplied(GOOD)).toBe(true);
  });

  it.each([
    ['a tool is allowed', GOOD.replace('allow: []', 'allow: [bash]')],
    ['the allow list is gone', GOOD.replace('    allow: []\n', '')],
    ['the native registry was renamed', GOOD.replace('- id: tool-registry-native', '- id: tool-registry-v2')],
    ['the native registry appears twice', `${GOOD}- id: tool-registry-native\n`],
    ['the PTC registry is on', GOOD.replace('- id: tool-registry-ptc\n  disabled: true', '- id: tool-registry-ptc')],
    ['log upload is on', GOOD.replace('- id: session-log-deepseek\n  disabled: true', '- id: session-log-deepseek')],
    ['the dump is empty', ''],
  ])('refuses when %s', (_name, dump) => {
    expect(voicePatchApplied(dump)).toBe(false);
  });
});
