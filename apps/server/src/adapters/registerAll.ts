import { dirname, join } from 'path';
import { homedir } from 'os';
import { spawn as nodeSpawn } from 'child_process';
import type { AgentAdapter } from '@tierwyn/shared';
import type { AdapterFactoryOpts } from '../registry.js';
import { sandboxSpawnFor, withPwdSpawn } from '../sandbox/bwrap.js';
import { ClaudeCodeAdapter } from './claude-code/index.js';
import { PiAdapter } from './pi/index.js';
import { AntigravityAdapter } from './antigravity/index.js';
import { OpenCodeAdapter } from './opencode/index.js';
import { HermesAdapter } from './hermes/index.js';
import { CodexAdapter } from './codex/index.js';
import { GrokBuildAdapter } from './grok-build/index.js';
import { KiroAdapter } from './kiro/index.js';
import { QwenAdapter } from './qwen/index.js';
import { OpenClawAdapter } from './openclaw/index.js';
import { CopilotAdapter } from './copilot/index.js';
import { KimiAdapter } from './kimi/index.js';
import { DeepSeekAdapter, deepSeekSteerPatchPath } from './deepseek/index.js';

type StdioRegistry = {
  register(
    type: string,
    f: (opts?: AdapterFactoryOpts) => AgentAdapter,
    label?: string,
  ): void;
};

/** Always inject a spawn that sets `PWD=cwd`. Sandboxed path also wraps bwrap. */
const isolatedOf = (opts?: AdapterFactoryOpts) => opts?.isolated ?? opts?.superSandbox;

const sb = (type: string, opts?: AdapterFactoryOpts, extraRo?: string[]) =>
  isolatedOf(opts) || opts?.sandbox
    ? { spawn: sandboxSpawnFor(type, {
        customPaths: opts?.sandboxPaths,
        roots: opts?.sandboxRoots,
        extraDeny: opts?.sandboxDeny,
        extraRo,
        artifactsDir: opts?.artifactsDir,
        masks: opts?.sandboxMasks,
        projectName: opts?.sandboxProjectName,
        net: opts?.net,
        isolated: isolatedOf(opts),
      }), sandboxed: true as const }
    : { spawn: withPwdSpawn(nodeSpawn) };

export function registerStdioAdapters(
  reg: StdioRegistry,
  defaultMode: () => 'bypass' | 'questions' | 'prompt',
): void {
  reg.register('claude-code', (opts) => new ClaudeCodeAdapter({
    interactionMode: opts?.interactionMode ?? defaultMode(),
    ...(isolatedOf(opts) ? { claudeHome: join(isolatedOf(opts)!.spec.dummyHome, '.claude') } : {}),
    ...sb('claude-code', opts),
  }), 'Claude Code');
  reg.register('pi', (opts) => new PiAdapter({
    ...sb('pi', opts),
    interactionMode: opts?.interactionMode ?? defaultMode(),
    // In-box path after dummy `.pi` bind. dummyHome itself is not mounted.
    ...(isolatedOf(opts) ? { sessionDir: join(homedir(), '.pi', 'agent', 'sessions') } : {}),
  }), 'Pi');
  reg.register('antigravity', (opts) => {
    const iso = isolatedOf(opts);
    const agyDir = iso ? join(iso.spec.dummyHome, '.gemini', 'antigravity-cli') : undefined;
    return new AntigravityAdapter({
      interactionMode: opts?.interactionMode ?? defaultMode(),
      // cliBase stays on the host: token check + tierwyn-prompt are staged from there.
      ...(agyDir ? {
        conversationsDir: join(agyDir, 'conversations'),
        projectsCachePath: join(agyDir, 'cache', 'projects.json'),
      } : {}),
      ...sb('antigravity', opts),
    });
  }, 'Antigravity');
  reg.register('opencode', (opts) => new OpenCodeAdapter({
    interactionMode: opts?.interactionMode ?? defaultMode(),
    ...sb('opencode', opts),
  }), 'OpenCode');
  reg.register(
    'kilocode',
    (opts) => new OpenCodeAdapter({
      bin: 'kilo',
      label: 'Kilo',
      agentType: 'kilocode',
      interactionMode: opts?.interactionMode ?? defaultMode(),
      configDir: join(homedir(), '.config', 'kilo'),
      dbPath: join(homedir(), '.local', 'share', 'kilo', 'kilo.db'),
      // Kilo personal skills live here (not in the XDG config dir);
      // ~/.agents/skills is the cross-agent default kilo also loads.
      skillDirs: [join(homedir(), '.kilo', 'skills'), join(homedir(), '.agents', 'skills')],
      ...sb('kilocode', opts),
    }),
    'KiloCode',
  );
  reg.register('hermes', (opts) => new HermesAdapter({
    interactionMode: opts?.interactionMode ?? defaultMode(),
    ...sb('hermes', opts),
  }), 'Hermes');
  reg.register('codex', (opts) => new CodexAdapter({
    interactionMode: opts?.interactionMode ?? defaultMode(),
    ...(isolatedOf(opts) ? { codexHome: join(isolatedOf(opts)!.spec.dummyHome, '.codex') } : {}),
    ...sb('codex', opts),
  }), 'Codex');
  reg.register('grok-build', (opts) => new GrokBuildAdapter({
    interactionMode: opts?.interactionMode ?? defaultMode(),
    ...sb('grok-build', opts),
  }), 'Grok Build');
  reg.register('kiro', (opts) => new KiroAdapter({
    interactionMode: opts?.interactionMode ?? defaultMode(),
    ...sb('kiro', opts),
  }), 'Kiro');
  reg.register('qwen', (opts) => new QwenAdapter({
    interactionMode: opts?.interactionMode ?? defaultMode(),
    ...sb('qwen', opts),
  }), 'Qwen Code');
  reg.register('openclaw', (opts) => new OpenClawAdapter({ ...sb('openclaw', opts) }), 'OpenClaw');
  reg.register('copilot', (opts) => new CopilotAdapter({
    transport: process.env.TIERWYN_COPILOT_TRANSPORT === 'jsonl' ? 'jsonl' : 'acp',
    interactionMode: opts?.interactionMode ?? defaultMode(),
    ...sb('copilot', opts),
  }), 'GitHub Copilot');
  reg.register('kimi', (opts) => new KimiAdapter({
    interactionMode: opts?.interactionMode ?? defaultMode(),
    ...sb('kimi', opts),
  }), 'Kimi Code');
  reg.register('deepseek', (opts) => {
    const iso = isolatedOf(opts);
    return new DeepSeekAdapter({
      ...(iso ? { dshHome: join(iso.spec.dummyHome, '.dsh'), isolated: true } : {}),
      ...sb('deepseek', opts, iso ? [dirname(deepSeekSteerPatchPath())] : undefined),
      sandboxed: Boolean(iso || opts?.sandbox),
    });
  }, 'DeepSeek Harness');
}
