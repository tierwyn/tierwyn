import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { parseSkillFrontmatter, scanSkillDir, scanSkillDirs, scanGeminiPluginSkills, scanProjectSkillDirs } from './skillScan.js';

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
});
