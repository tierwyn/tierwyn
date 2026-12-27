/** Agent home bind profiles. */

export interface SandboxProfile {
  rw: string[];
  ro?: string[];
}

export const SANDBOX_PROFILES: Record<string, SandboxProfile> = {
  'claude-code': { rw: ['.claude', '.claude.json'] },
  codex: { rw: ['.codex'] },
  opencode: {
    rw: ['.config/opencode', '.local/share/opencode', '.local/state/opencode'],
    ro: ['.opencode/bin'],
  },
  kilocode: {
    // kilo-uts holds Kilo's sign-in keyring; without it gateway models answer "You need to sign in".
    rw: ['.config/kilo', '.local/share/kilo', '.local/share/kilo-uts', '.local/state/kilo', '.kilo'],
    ro: ['.agents/skills'],
  },
  qwen: { rw: ['.qwen'] },
  kimi: { rw: ['.kimi-code'] },
  kiro: { rw: ['.kiro', '.local/share/kiro-cli'] },
  hermes: { rw: ['.hermes'] },
  pi: { rw: ['.pi'] },
  deepseek: { rw: ['.dsh'] },
  // Unified Cursor + Grok CLI: also reads ~/.cursor (skills, agents, hooks, mcp.json) and writes
  // sandbox-policies + its bundled skills-cursor on start (strace of session/new). Everything else
  // under ~/.cursor (chats, projects, statsig cache) stays unreachable.
  'grok-build': {
    rw: [
      '.grok',
      '.config/cursor',
      '.cursor/acp-sessions',
      '.cursor/cli-config.json',
      '.cursor/sandbox-policies',
      '.cursor/skills-cursor',
    ],
    ro: ['.cursor/skills', '.cursor/agents', '.cursor/hooks.json', '.cursor/mcp.json'],
  },
  antigravity: { rw: ['.gemini', '.config/antigravity'] },
  openclaw: { rw: ['.openclaw'] },
  copilot: { rw: ['.copilot'], ro: ['.agents/skills'] },
};

export function hasSandboxProfile(agent: string): boolean {
  return Object.hasOwn(SANDBOX_PROFILES, agent);
}
