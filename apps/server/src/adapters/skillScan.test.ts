import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { parseSkillFrontmatter, scanSkillDir, scanSkillDirs, scanGeminiPluginSkills, scanProjectSkillDirs, scanCursorPluginCache } from './skillScan.js';

describe('skillScan', () => {
  it('parseSkillFrontmatter extracts name and description', () => {
    const content = `---
name: find-skills
description: Helps users discover skills
---
# Body
`;
    expect(parseSkillFrontmatter(content)).toEqual({
      name: 'find-skills',
      description: 'Helps users discover skills',
    });
  });

  it('scanSkillDir reads SKILL.md directories', () => {
    const root = mkdtempSync(join(tmpdir(), 'tierwyn-skills-'));
    const skillDir = join(root, 'find-skills');
    mkdirSync(skillDir);
    writeFileSync(join(skillDir, 'SKILL.md'), `---
name: find-skills
description: Discover skills
---
`);
    const cmds = scanSkillDir(root);
    expect(cmds).toEqual([{
      name: 'find-skills',
      label: 'find-skills',
      description: 'Discover skills',
      sourceDetail: 'skill',
    }]);
  });

  it('scanSkillDirs dedupes by name', () => {
    const a = mkdtempSync(join(tmpdir(), 'tierwyn-a-'));
    const b = mkdtempSync(join(tmpdir(), 'tierwyn-b-'));
    for (const root of [a, b]) {
      const skillDir = join(root, 'dup');
      mkdirSync(skillDir);
      writeFileSync(join(skillDir, 'SKILL.md'), `---
name: dup
description: first
---
`);
    }
    writeFileSync(join(join(b, 'dup'), 'SKILL.md'), `---
name: dup
description: second
---
`);
    const cmds = scanSkillDirs([a, b]);
    expect(cmds).toHaveLength(1);
    expect(cmds[0].description).toBe('first');
  });

  it('scanGeminiPluginSkills discovers skills inside plugin folders', () => {
    const pluginsRoot = mkdtempSync(join(tmpdir(), 'tierwyn-plugins-'));
    const pluginA = join(pluginsRoot, 'plugin-a', 'skills', 'skill-1');
    mkdirSync(pluginA, { recursive: true });
    writeFileSync(join(pluginA, 'SKILL.md'), `---
name: skill-1
description: Skill from plugin A
---
`);
    const cmds = scanGeminiPluginSkills(pluginsRoot);
    expect(cmds).toEqual([{
      name: 'skill-1',
      label: 'skill-1',
      description: 'Skill from plugin A',
      sourceDetail: 'skill',
    }]);
  });

  it('scanProjectSkillDirs walks ancestors, nearest wins, stops at .git', () => {
    const outer = mkdtempSync(join(tmpdir(), 'tierwyn-proj-outer-'));
    mkdirSync(join(outer, '.claude', 'skills', 'outer'), { recursive: true });
    writeFileSync(join(outer, '.claude', 'skills', 'outer', 'SKILL.md'), `---
name: outer
description: above-git
---
`);
    const root = join(outer, 'root');
    mkdirSync(join(root, '.git'), { recursive: true });
    mkdirSync(join(root, '.claude', 'skills', 'a'), { recursive: true });
    writeFileSync(join(root, '.claude', 'skills', 'a', 'SKILL.md'), `---
name: a
description: from-root
---
`);
    const pkg = join(root, 'pkg');
    mkdirSync(join(pkg, '.claude', 'skills', 'b'), { recursive: true });
    mkdirSync(join(pkg, '.claude', 'skills', 'a'), { recursive: true });
    writeFileSync(join(pkg, '.claude', 'skills', 'b', 'SKILL.md'), `---
name: b
description: pkg-b
---
`);
    writeFileSync(join(pkg, '.claude', 'skills', 'a', 'SKILL.md'), `---
name: a
description: nearest
---
`);
    const cmds = scanProjectSkillDirs(pkg);
    expect(new Set(cmds.map((c) => c.name))).toEqual(new Set(['b', 'a']));
    expect(cmds.find((c) => c.name === 'a')?.description).toBe('nearest');
    expect(cmds.find((c) => c.name === 'outer')).toBeUndefined();
    expect(cmds.every((c) => c.sourceDetail === 'skill')).toBe(true);
  });

  it('scanProjectSkillDirs with no .git stops at stopAt exclusive', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tierwyn-proj-stop-'));
    mkdirSync(join(tmp, '.claude', 'skills', 'stop-skill'), { recursive: true });
    writeFileSync(join(tmp, '.claude', 'skills', 'stop-skill', 'SKILL.md'), `---
name: stop-skill
description: at-stop
---
`);
    const pkg = join(tmp, 'pkg');
    mkdirSync(join(pkg, '.claude', 'skills', 'pkg-skill'), { recursive: true });
    writeFileSync(join(pkg, '.claude', 'skills', 'pkg-skill', 'SKILL.md'), `---
name: pkg-skill
description: in-pkg
---
`);
    const cmds = scanProjectSkillDirs(pkg, tmp);
    expect(cmds.map((c) => c.name)).toEqual(['pkg-skill']);
  });

  it('scanProjectSkillDirs walks a custom subdir (default stays .claude/skills)', () => {
    const outer = mkdtempSync(join(tmpdir(), 'tierwyn-proj-agents-'));
    const root = join(outer, 'root');
    mkdirSync(join(root, '.claude', 'skills', 'claude-only'), { recursive: true });
    writeFileSync(join(root, '.claude', 'skills', 'claude-only', 'SKILL.md'), `---
name: claude-only
description: claude
---
`);
    mkdirSync(join(root, '.agents', 'skills', 'agents-skill'), { recursive: true });
    writeFileSync(join(root, '.agents', 'skills', 'agents-skill', 'SKILL.md'), `---
name: agents-skill
description: agents
---
`);

    expect(scanProjectSkillDirs(root, outer).map((c) => c.name)).toEqual(['claude-only']);
    expect(scanProjectSkillDirs(root, outer, join('.agents', 'skills')).map((c) => c.name)).toEqual(['agents-skill']);
  });

  function writeSkill(dir: string, name: string, description: string) {
    const skillDir = join(dir, name);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n`);
  }

  it('scanCursorPluginCache skips versions without .cache-complete', () => {
    const cache = mkdtempSync(join(tmpdir(), 'tierwyn-cursor-cache-'));
    const complete = join(cache, 'm1', 'plugin-a', 'aaa');
    writeSkill(join(complete, 'skills'), 's1', 'complete');
    writeFileSync(join(complete, '.cache-complete'), '');
    const incomplete = join(cache, 'm1', 'plugin-b', 'bbb');
    writeSkill(join(incomplete, 'skills'), 's2', 'incomplete');
    expect(scanCursorPluginCache(cache).map((c) => c.name)).toEqual(['s1']);
  });

  it('prefers the newest completed version of one plugin', () => {
    const cache = mkdtempSync(join(tmpdir(), 'tierwyn-cursor-cache-'));
    const v1 = join(cache, 'm1', 'plugin-a', 'v1');
    writeSkill(join(v1, 'skills'), 's-old', 'old');
    writeFileSync(join(v1, '.cache-complete'), '');
    const v2 = join(cache, 'm1', 'plugin-a', 'v2');
    writeSkill(join(v2, 'skills'), 's-new', 'new');
    writeFileSync(join(v2, '.cache-complete'), '');
    const now = Date.now() / 1000;
    utimesSync(join(v1, '.cache-complete'), now - 10, now - 10);
    utimesSync(join(v2, '.cache-complete'), now, now);
    expect(scanCursorPluginCache(cache).map((c) => c.name)).toEqual(['s-new']);
  });

  it('honours a relative manifest skills path and ignores escaping ones', () => {
    const cache = mkdtempSync(join(tmpdir(), 'tierwyn-cursor-cache-'));
    const pluginA = join(cache, 'm1', 'plugin-a', 'v1');
    mkdirSync(join(pluginA, '.cursor-plugin'), { recursive: true });
    writeFileSync(join(pluginA, '.cursor-plugin', 'plugin.json'), JSON.stringify({ skills: 'cli/skills' }));
    writeSkill(join(pluginA, 'cli', 'skills'), 's3', 'from-cli');
    writeFileSync(join(pluginA, '.cache-complete'), '');
    const pluginB = join(cache, 'm1', 'plugin-b', 'v1');
    mkdirSync(join(pluginB, '.cursor-plugin'), { recursive: true });
    writeFileSync(join(pluginB, '.cursor-plugin', 'plugin.json'), JSON.stringify({ skills: '../../etc' }));
    writeSkill(join(pluginB, 'skills'), 's4', 'fallback');
    writeFileSync(join(pluginB, '.cache-complete'), '');
    expect(scanCursorPluginCache(cache).map((c) => c.name).sort()).toEqual(['s3', 's4']);
  });

  it('returns [] when the plugin cache is missing', () => {
    expect(scanCursorPluginCache(join(tmpdir(), 'no-such-cache'))).toEqual([]);
  });
});
