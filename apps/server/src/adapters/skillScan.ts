import { readFileSync, readdirSync, existsSync, statSync } from 'fs';
import { homedir } from 'os';
import { dirname, join, isAbsolute } from 'path';
import type { CommandDescriptor } from '@tierwyn/shared';

export function parseSkillFrontmatter(content: string): { name?: string; description?: string } {
  const match = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const frontmatter = match[1];
  const name = frontmatter.match(/^name:\s*(.+)$/m)?.[1]?.trim();
  const description = frontmatter.match(/^description:\s*(.+)$/m)?.[1]?.trim();
  return { name, description };
}

export function scanSkillDir(dir: string): CommandDescriptor[] {
  if (!existsSync(dir)) return [];
  const out: CommandDescriptor[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillPath = join(dir, entry.name, 'SKILL.md');
    if (!existsSync(skillPath)) continue;
    try {
      const content = readFileSync(skillPath, 'utf-8');
      const fm = parseSkillFrontmatter(content);
      const name = fm.name ?? entry.name;
      out.push({
        name,
        label: name,
        description: fm.description ?? '',
        sourceDetail: 'skill',
      });
    } catch {
      // skip unreadable entries
    }
  }
  return out;
}

/** Scan multiple directories; first occurrence wins for duplicate names. */
export function scanSkillDirs(dirs: string[]): CommandDescriptor[] {
  const seen = new Set<string>();
  const out: CommandDescriptor[] = [];
  for (const dir of dirs) {
    for (const cmd of scanSkillDir(dir)) {
      if (seen.has(cmd.name)) continue;
      seen.add(cmd.name);
      out.push(cmd);
    }
  }
  return out;
}

/**
 * Walk `<dir>/<subdir>` (default `.claude/skills`) from `startDir` up through ancestors.
 * Stops after the first dir that contains `.git` (inclusive), at `stopAt`
 * (default `os.homedir()`, exclusive), or at `/`. Nearest dir wins on duplicate names.
 * Codex reads `.agents/skills` instead of `.claude/skills`.
 */
export function scanProjectSkillDirs(startDir: string, stopAt: string = homedir(), subdir: string = join('.claude', 'skills')): CommandDescriptor[] {
  const seen = new Set<string>();
  const out: CommandDescriptor[] = [];
  let dir = startDir;
  while (dir && dir !== stopAt) {
    for (const cmd of scanSkillDir(join(dir, subdir))) {
      if (seen.has(cmd.name)) continue;
      seen.add(cmd.name);
      out.push(cmd);
    }
    if (existsSync(join(dir, '.git')) || dir === '/') break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

/** Walk claude plugin cache: plugins/cache/<marketplace>/<plugin>/<version>/skills/ */
export function walkPluginSkillCache(pluginsCacheDir: string): CommandDescriptor[] {
  if (!existsSync(pluginsCacheDir)) return [];
  const out: CommandDescriptor[] = [];
  const seen = new Set<string>();
  const walk = (dir: string) => {
    for (const cmd of scanSkillDir(dir)) {
      if (seen.has(cmd.name)) continue;
      seen.add(cmd.name);
      out.push(cmd);
    }
  };
  try {
    for (const marketplace of readdirSync(pluginsCacheDir, { withFileTypes: true })) {
      if (!marketplace.isDirectory()) continue;
      const marketplaceDir = join(pluginsCacheDir, marketplace.name);
      for (const plugin of readdirSync(marketplaceDir, { withFileTypes: true })) {
        if (!plugin.isDirectory()) continue;
        const pluginDir = join(marketplaceDir, plugin.name);
        for (const version of readdirSync(pluginDir, { withFileTypes: true })) {
          if (!version.isDirectory()) continue;
          walk(join(pluginDir, version.name, 'skills'));
        }
      }
    }
  } catch {
    // best-effort — malformed cache layout
  }
  return out;
}

/** Skills dir for a cursor plugin version: `.cursor-plugin/plugin.json` `skills` when it is a relative path without `..`; otherwise `skills`. */
function skillsDirFor(versionDir: string): string {
  try {
    const raw = readFileSync(join(versionDir, '.cursor-plugin', 'plugin.json'), 'utf-8');
    const skills = JSON.parse(raw)?.skills;
    if (typeof skills === 'string' && skills && !skills.includes('..') && !isAbsolute(skills)) {
      return skills;
    }
  } catch {
    // missing or invalid manifest — default layout
  }
  return 'skills';
}

/**
 * Walk cursor plugin cache: plugins/cache/<marketplace>/<plugin>/<version>/.
 * Only versions with a `.cache-complete` marker count; the newest complete
 * version per plugin wins (marker mtime; first wins on a tie). Skills live
 * under the version's `skills` dir, or a relative `skills` path from
 * `.cursor-plugin/plugin.json`. Missing directory → []; never throws.
 */
export function scanCursorPluginCache(pluginsCacheDir: string): CommandDescriptor[] {
  if (!existsSync(pluginsCacheDir)) return [];
  const out: CommandDescriptor[] = [];
  const seen = new Set<string>();
  const collect = (dir: string) => {
    for (const cmd of scanSkillDir(dir)) {
      if (seen.has(cmd.name)) continue;
      seen.add(cmd.name);
      out.push(cmd);
    }
  };
  try {
    for (const marketplace of readdirSync(pluginsCacheDir, { withFileTypes: true })) {
      if (!marketplace.isDirectory()) continue;
      const marketplaceDir = join(pluginsCacheDir, marketplace.name);
      let plugins: ReturnType<typeof readdirSync>;
      try {
        plugins = readdirSync(marketplaceDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const plugin of plugins) {
        if (!plugin.isDirectory()) continue;
        const pluginDir = join(marketplaceDir, plugin.name);
        let versions: ReturnType<typeof readdirSync>;
        try {
          versions = readdirSync(pluginDir, { withFileTypes: true });
        } catch {
          continue;
        }
        let best: { dir: string; mtime: number } | null = null;
        for (const version of versions) {
          if (!version.isDirectory()) continue;
          const versionDir = join(pluginDir, version.name);
          const marker = join(versionDir, '.cache-complete');
          if (!existsSync(marker)) continue;
          let mtime: number;
          try {
            mtime = statSync(marker).mtimeMs;
          } catch {
            continue;
          }
          if (!best || mtime > best.mtime) best = { dir: versionDir, mtime };
        }
        if (best) collect(join(best.dir, skillsDirFor(best.dir)));
      }
    }
  } catch {
    // best-effort — malformed cache layout
  }
  return out;
}

/** Walk Gemini/Antigravity plugin directory: config/plugins/<plugin>/skills/ */
export function scanGeminiPluginSkills(pluginsDir: string): CommandDescriptor[] {
  if (!existsSync(pluginsDir)) return [];
  const out: CommandDescriptor[] = [];
  const seen = new Set<string>();
  try {
    for (const plugin of readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!plugin.isDirectory() && !plugin.isSymbolicLink()) continue;
      const skillsDir = join(pluginsDir, plugin.name, 'skills');
      for (const cmd of scanSkillDir(skillsDir)) {
        if (seen.has(cmd.name)) continue;
        seen.add(cmd.name);
        out.push(cmd);
      }
    }
  } catch {
    // best-effort
  }
  return out;
}

/** Scan opencode command templates: flat *.md files with YAML frontmatter. */
export function scanCommandTemplateDir(dir: string): CommandDescriptor[] {
  if (!existsSync(dir)) return [];
  const out: CommandDescriptor[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const name = entry.name.replace(/\.md$/, '');
    try {
      const content = readFileSync(join(dir, entry.name), 'utf-8');
      const fm = parseSkillFrontmatter(content);
      out.push({
        name: fm.name ?? name,
        label: fm.name ?? name,
        description: fm.description ?? '',
        sourceDetail: 'command-template',
      });
    } catch {
      out.push({ name, label: name, description: '', sourceDetail: 'command-template' });
    }
  }
  return out;
}
