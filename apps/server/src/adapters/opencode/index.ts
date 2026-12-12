import { EventEmitter } from 'events';
import { createInterface } from 'readline';
import { randomUUID } from 'crypto';
import { homedir } from 'os';
import { join } from 'path';
import { exec, spawn as nodeSpawn } from 'child_process';
import { buildChildEnv } from '../../childEnv.js';
import { termChildProcess } from '../../sandbox/bwrap.js';
import { promisify } from 'util';
import type { ChildProcess, SpawnOptions } from 'child_process';
import type {
  AgentAdapter, SessionConfig, Attachment, NormalisedEvent, ModelDescriptor, CommandDescriptor,
  EffortLevel, PromptOptions, InteractionMode, ResolvedMcpServer,
} from '@tierwyn/shared';
import { computeContextWindowPct } from '@tierwyn/shared';
import { mapOpenCodeEvent, usageFromOpenCodeFrame } from './mapping.js';
import { mapOpenCodeAcpUpdate, OpenCodeChildSessionTracker, type OpenCodeAcpUsage } from './acpMapping.js';
import { AcpStdioClient, type AcpSpawnFn } from '../acp/client.js';
import { ACP_CLIENT_CAPABILITIES, AcpSubagentTracker } from '../acp/subagents.js';
import {
  formatAcpPermissionChoices,
  pickAcpAutoAllow,
  type AcpPermissionOption,
} from '../acp/permissions.js';
import { acpMcpCaps, toAcpMcpServers } from '../../mcp/inject.js';
import { recordAcpMcpCaps } from '../../mcp/resolve.js';
import { withImagePathRefs } from '../../imageHelper.js';
import { scanSkillDirs, scanCommandTemplateDir } from '../skillScan.js';
import { capForArgvSpawn } from '../../compaction/primingCap.js';
import { openAgentSqliteReadonly } from '../agentSqlite.js';
import { safeNativeSessionId } from '../sessionId.js';

const execAsync = promisify(exec);

const ACP_PROTOCOL_VERSION = 1;

type SpawnFn = (cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv }) => ChildProcess;

export function detectPermissionBlock(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  // Ignore structured JSON frames: assistant text, tool calls, and tool results
  // often contain phrases like "awaiting approval", "permission denied", or
  // license text. Only unparsed plain-text CLI prompts/errors are permission blocks.
  if (trimmed.startsWith('{')) {
    try {
      JSON.parse(trimmed);
      return null;
    } catch {
      // Not valid JSON — fall through to plain-text regex
    }
  }
  if (/permission denied|requires approval|needs your approval|awaiting approval/i.test(trimmed)) {
    return 'The agent needed approval to continue, but this agent runs non-interactively in Tierwyn. '
      + 'Set its interaction mode to bypass, or run it interactively in a terminal.';
  }
  return null;
}

/**
 * Path to the opencode native SQLite session store.
 * We read sessions via the CLI (`opencode session list`), NOT by querying this DB directly.
 * Isolated here as a single constant so it can be overridden in tests or docs.
 */
export const OPENCODE_DB_PATH = join(homedir(), '.local', 'share', 'opencode', 'opencode.db');

const OPENCODE_VARIANTS = new Set(['minimal', 'low', 'high', 'max']);

/** Append per-turn OpenCode/KiloCode prompt-option flags after `--format json`. */
export function appendOpenCodePromptOptionArgs(args: string[], options?: PromptOptions | null): void {
  if (!options) return;
  const variant = options['variant'];
  if (typeof variant === 'string' && OPENCODE_VARIANTS.has(variant)) {
    args.push('--variant', variant);
  }
  if (options['thinking'] === true) args.push('--thinking');
  if (options['pure'] === true) args.push('--pure');
  const agent = options['agent'];
  if (typeof agent === 'string' && agent.trim()) args.push('--agent', agent);
}

type InnerSpawn = (cmd: string, args: string[], opts: SpawnOptions) => ChildProcess;

function defaultSpawn(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv },
  spawnImpl: InnerSpawn = nodeSpawn,
  agentType = 'opencode',
): ChildProcess {
  // Spawn the child in its own process group (`detached: true` makes the child
  // a pgrp leader via setpgid(0,0) before exec). This is critical: the opencode
  // Go binary contains signal-handling code that can deliver SIGKILL to its own
  // process group on fatal exit. Without detachment, that group is the parent's
  // group too, so the parent (Tierwyn server) dies silently with no catchable
  // signal, no apport core, and no journal entry — exactly the crash signature
  // we have been chasing.
  return spawnImpl(cmd, args, {
    cwd: opts.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
    env: buildChildEnv(opts.env, opts.cwd, agentType),
  });
}

function permissionSelected(optionId: string): { outcome: { outcome: 'selected'; optionId: string } } {
  return { outcome: { outcome: 'selected', optionId } };
}

function permissionCancelled(): { outcome: { outcome: 'cancelled' } } {
  return { outcome: { outcome: 'cancelled' } };
}

export class OpenCodeAdapter implements AgentAdapter {
  private _emitter = new EventEmitter();
  private _sessionId = '';
  private _nativeSessionId = '';
  private _resumeSessionId = '';
  private _model = '';
  private _cwd = '';
  private _seq = 0;
  private _child: ChildProcess | null = null;
  private _explicitFinish = false;
  private _trustRepoConfig = false;
  private _usage: Partial<Extract<NormalisedEvent, { type: 'status' }>['payload']> = {};
  private _lastUsage: OpenCodeAcpUsage = {};

  // ACP state
  private _acp: AcpStdioClient | null = null;
  private _accepting = false;
  private _turnInterrupted = false;
  private _subagents: AcpSubagentTracker | null = null;
  private _childSessions: OpenCodeChildSessionTracker | null = null;
  private _pendingInteractions = new Map<string, (decision: unknown) => void>();
  private _mcpServers: ResolvedMcpServer[] = [];
  private _mcpCaps: { http?: boolean; sse?: boolean } | undefined;
  private _getNextSteer?: () => Promise<{ text: string; attachments?: Attachment[] } | null>;
  private _interactionMode: InteractionMode;
  /** True when the live ACP child was spawned with OPENCODE_PERMISSION/KILO_PERMISSION=ask. */
  private _acpAskBound = false;

  private readonly _bin: string;
  private readonly _agentType: string;
  private readonly _transport: 'acp' | 'json';
  private readonly _innerSpawn: InnerSpawn;
  readonly _spawn: SpawnFn;
  private readonly _spawnFn: SpawnFn;
  private readonly _label: string;
  private readonly _configDir: string;
  private readonly _dbPath: string;
  private readonly _skillDirs: string[];

  constructor(opts: {
    spawn?: SpawnFn | AcpSpawnFn;
    spawnFn?: SpawnFn | AcpSpawnFn;
    bin?: string;
    label?: string;
    configDir?: string;
    dbPath?: string;
    skillDirs?: string[];
    agentType?: string;
    interactionMode?: InteractionMode;
    transport?: 'acp' | 'json';
  } = {}) {
    this._bin = opts.bin ?? 'opencode';
    this._agentType = opts.agentType ?? 'opencode';
    this._transport = opts.transport ?? 'acp';
    this._interactionMode = opts.interactionMode ?? 'bypass';
    this._innerSpawn = (opts.spawn ?? opts.spawnFn ?? nodeSpawn) as InnerSpawn;
    this._spawnFn = (c, a, o) => defaultSpawn(c, a, o, this._innerSpawn, this._agentType);
    this._spawn = this._spawnFn;
    this._label = opts.label ?? 'OpenCode';
    this._configDir = opts.configDir ?? join(homedir(), '.config', 'opencode');
    this._dbPath = opts.dbPath ?? join(homedir(), '.local', 'share', 'opencode', 'opencode.db');
    // Extra skill directories beyond <configDir>/skills. Kilo loads personal
    // skills from ~/.kilo/skills and ~/.agents/skills (agentskills.io), not
    // from the XDG config dir, so kilocode passes both here.
    this._skillDirs = opts.skillDirs ?? [];
  }

  streamEvents(): EventEmitter {
    return this._emitter;
  }

  private _emit(event: Omit<NormalisedEvent, 'sessionId' | 'seq' | 'ts'>): void {
    const full: NormalisedEvent = {
      ...event,
      sessionId: this._sessionId,
      seq: ++this._seq,
      ts: Date.now(),
    } as NormalisedEvent;
    this._emitter.emit('event', full);
  }

  async setPermissionMode(mode: InteractionMode): Promise<void> {
    if (this._acp && (mode === 'prompt') !== this._acpAskBound) {
      throw new Error('opencode permission policy is bound at spawn');
    }
    this._interactionMode = mode;
  }

  async start(config: SessionConfig): Promise<void> {
    this._sessionId = config.sessionId;
    this._model = config.model;
    this._cwd = config.cwd ?? '';
    this._resumeSessionId = safeNativeSessionId(config.nativeSessionId) ?? '';
    this._nativeSessionId = '';
    this._seq = 0;
    this._child = null;
    this._explicitFinish = false;
    this._trustRepoConfig = config.trustRepoConfig === true;
    this._usage = {};
    this._lastUsage = {};
    this._mcpServers = config.textOnly ? [] : (config.mcpServers ?? []);
    this._mcpCaps = undefined;
    this._getNextSteer = config.getNextSteer;
    this._pendingInteractions.clear();
    this._accepting = false;
    this._turnInterrupted = false;

    if (this._transport === 'acp') {
      await this._connectAcp();
    }
  }

  private async _connectAcp(): Promise<void> {
    const extraEnv: NodeJS.ProcessEnv = {};
    if (!this._trustRepoConfig) {
      extraEnv.OPENCODE_DISABLE_PROJECT_CONFIG = '1';
      extraEnv.KILO_DISABLE_PROJECT_CONFIG = '1';
    }
    // Default permission is `allow`, so ACP never asks unless told to.
    if (this._interactionMode === 'prompt') {
      const ask = JSON.stringify({ edit: 'ask', bash: 'ask', webfetch: 'ask' });
      extraEnv.OPENCODE_PERMISSION = ask;
      extraEnv.KILO_PERMISSION = ask;
    }
    this._acpAskBound = this._interactionMode === 'prompt';

    const acp = new AcpStdioClient({
      bin: this._bin,
      subcommandArgs: ['acp'],
      agentType: this._agentType,
      detached: true,
      spawn: this._innerSpawn,
      onRequest: (method, params, reply, fail) => {
        if (method === 'session/request_permission') {
          this._onAcpPermissionRequest(params, reply);
        } else {
          fail(-32601, `method not supported: ${method}`);
        }
      },
    });
    this._acp = acp;

    this._subagents?.close();
    this._subagents = new AcpSubagentTracker({
      emit: (ev) => this._emit(ev),
    });
    this._childSessions?.close();
    this._childSessions = new OpenCodeChildSessionTracker({
      emit: (ev) => this._emit(ev),
    });

    acp.on('notification', ({ method, params }: { method: string; params: Record<string, unknown> }) => {
      if (method !== 'session/update') return;
      const update = (params.update ?? {}) as Record<string, unknown>;

      // Always track live context-window usage even outside active turn gate.
      const mapped = mapOpenCodeAcpUpdate(params);
      if (mapped.usage) {
        this._lastUsage = { ...this._lastUsage, ...mapped.usage };
      }

      if (!this._accepting) return;
      if (this._subagents?.observe(update)) return;
      this._childSessions?.observe(params, (id) => this._subagents?.has(id) ?? false);
      for (const partial of mapped.events) {
        this._emit(partial);
      }
    });

    acp.on('error', (err: Error) => {
      this._accepting = false;
      this._emit({ type: 'error', payload: { message: err.message } });
      this._emit({ type: 'status', payload: { status: 'error' } });
      this._emitter.emit('end');
    });

    acp.start({
      cwd: this._cwd || undefined,
      extraEnv,
    });

    const init = await acp.request<{
      agentCapabilities?: {
        loadSession?: boolean;
        mcpCapabilities?: { http?: boolean; sse?: boolean };
      };
    }>('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: ACP_CLIENT_CAPABILITIES,
    });

    this._mcpCaps = acpMcpCaps(init);
    recordAcpMcpCaps(this._agentType, this._mcpCaps);
    const mcpServers = toAcpMcpServers(this._mcpServers, this._mcpCaps);

    const cwd = this._cwd || process.cwd();
    const canLoad = Boolean(init.agentCapabilities?.loadSession);
    if (this._resumeSessionId && canLoad) {
      await acp.request('session/load', { sessionId: this._resumeSessionId, cwd, mcpServers });
      this._nativeSessionId = this._resumeSessionId;
    } else {
      const created = await acp.request<{ sessionId?: string }>('session/new', { cwd, mcpServers });
      this._nativeSessionId = safeNativeSessionId(created.sessionId) ?? '';
    }

    if (this._model && this._nativeSessionId) {
      try {
        await acp.request('session/set_model', {
          sessionId: this._nativeSessionId,
          modelId: this._model,
        });
      } catch { /* best-effort model pin */ }
    }
  }

  private _donePayload(): Extract<NormalisedEvent, { type: 'status' }>['payload'] {
    const contextWindowPct = this._lastUsage.used !== undefined
      ? computeContextWindowPct(this._lastUsage.used, this._lastUsage.size)
      : undefined;
    return {
      status: 'done',
      ...this._usage,
      ...(this._lastUsage.costUsd !== undefined && this._usage.costUsd === undefined
        ? { costUsd: this._lastUsage.costUsd }
        : {}),
      ...(contextWindowPct !== undefined ? { contextWindowPct } : {}),
    };
  }

  private _mergePromptResultUsage(rawUsage: unknown): void {
    if (!rawUsage || typeof rawUsage !== 'object') return;
    const u = rawUsage as Record<string, unknown>;
    if (typeof u.inputTokens === 'number' && Number.isFinite(u.inputTokens)) {
      this._usage.inputTokens = u.inputTokens;
    }
    if (typeof u.outputTokens === 'number' && Number.isFinite(u.outputTokens)) {
      this._usage.outputTokens = u.outputTokens;
    }
    if (typeof u.cachedReadTokens === 'number' && Number.isFinite(u.cachedReadTokens)) {
      this._usage.cacheReadTokens = u.cachedReadTokens;
    }
  }

  async sendPrompt(
    text: string,
    attachments?: Attachment[],
    model?: string,
    _effort?: EffortLevel,
    options?: PromptOptions,
  ): Promise<void> {
    if (this._transport === 'json') {
      return this._sendPromptJson(text, attachments, model, options);
    }

    const acp = this._acp;
    if (!acp) throw new Error('OpenCodeAdapter.sendPrompt called before start()');

    if (model && model !== this._model && this._nativeSessionId) {
      this._model = model;
      try {
        await acp.request('session/set_model', {
          sessionId: this._nativeSessionId,
          modelId: model,
        });
      } catch { /* best-effort */ }
    }

    this._accepting = true;
    this._turnInterrupted = false;
    this._usage = {};
    this._emit({ type: 'status', payload: { status: 'running' } });

    let errored = false;
    try {
      const result = await acp.request<{ stopReason?: string; usage?: unknown }>('session/prompt', {
        sessionId: this._nativeSessionId,
        prompt: [{ type: 'text', text: withImagePathRefs(text, attachments) }],
      });
      this._mergePromptResultUsage(result?.usage);
    } catch (err) {
      if (!this._turnInterrupted) {
        errored = true;
        this._emit({ type: 'error', payload: { message: err instanceof Error ? err.message : String(err) } });
        this._emit({ type: 'status', payload: { status: 'error' } });
      }
    } finally {
      this._turnInterrupted = false;
      this._accepting = false;
    }

    if (!errored) {
      this._emit({ type: 'message', payload: { chunk: '', final: true } });
      this._emit({ type: 'status', payload: this._donePayload() });
    }

    if (this._getNextSteer && !errored) {
      void this._runSteerLoop().catch(() => { /* swallow — loop exit is benign */ });
    } else {
      this._emitter.emit('end');
    }
  }

  private async _runSteerLoop(): Promise<void> {
    while (this._acp && this._getNextSteer) {
      let next: { text: string; attachments?: Attachment[] } | null;
      try {
        next = await this._getNextSteer();
      } catch {
        break;
      }
      if (!next) break;
      const acp = this._acp;
      if (!acp) break;
      try {
        this._accepting = true;
        this._usage = {};
        this._emit({ type: 'status', payload: { status: 'running' } });
        const result = await acp.request<{ stopReason?: string; usage?: unknown }>('session/prompt', {
          sessionId: this._nativeSessionId,
          prompt: [{ type: 'text', text: withImagePathRefs(next.text, next.attachments) }],
        });
        this._mergePromptResultUsage(result?.usage);
        this._emit({ type: 'message', payload: { chunk: '', final: true } });
        this._emit({ type: 'status', payload: this._donePayload() });
      } catch (err) {
        if (!this._turnInterrupted) {
          this._emit({ type: 'error', payload: { message: err instanceof Error ? err.message : String(err) } });
          this._emit({ type: 'status', payload: { status: 'error' } });
          break;
        }
        this._emit({ type: 'message', payload: { chunk: '', final: true } });
        this._emit({ type: 'status', payload: this._donePayload() });
      } finally {
        this._turnInterrupted = false;
        this._accepting = false;
      }
    }
    this._emitter.emit('end');
  }

  private _sendPromptJson(
    text: string,
    attachments?: Attachment[],
    model?: string,
    options?: PromptOptions,
  ): Promise<void> {
    const effectiveModel = model ?? this._model;

    // Build args: opencode run --format json [options] [--model <model>] [--session <id>] [-f <file>...] "<text>"
    const args: string[] = ['run', '--format', 'json'];
    appendOpenCodePromptOptionArgs(args, options);
    if (effectiveModel) args.push('--model', effectiveModel);
    if (this._resumeSessionId) args.push('--session', this._resumeSessionId);
    // opencode accepts images via the -f/--file flag. We require a tempPath
    // (always provided by sessionManager for non-empty attachments); if absent
    // we silently skip rather than abort the whole turn.
    for (const att of attachments ?? []) {
      if (att.tempPath) {
        args.push('--file', att.tempPath);
      }
    }
    args.push(capForArgvSpawn(text));

    return this._spawnAndDrainJson(args);
  }

  async runCommand(name: string, args?: string, options?: PromptOptions): Promise<void> {
    if (this._transport === 'acp') {
      const prefix = `/${name}`;
      const trailing = args?.trim();
      await this.sendPrompt(trailing ? `${prefix} ${trailing}` : prefix, undefined, undefined, undefined, options);
      return;
    }

    const effectiveModel = this._model;
    const runArgs: string[] = ['run', '--format', 'json'];
    appendOpenCodePromptOptionArgs(runArgs, options);
    runArgs.push('--command', name);
    if (effectiveModel) runArgs.push('--model', effectiveModel);
    if (this._resumeSessionId) runArgs.push('--session', this._resumeSessionId);
    const trailing = args?.trim();
    if (trailing) runArgs.push(trailing);

    return this._spawnAndDrainJson(runArgs);
  }

  /** Soft-end the live ACP prompt (`session/cancel`) without killing the process. */
  interruptTurn(): void {
    if (!this._acp || !this._nativeSessionId) return;
    this._turnInterrupted = true;
    this._acp.notify('session/cancel', { sessionId: this._nativeSessionId });
  }

  async stopHelper(taskId: string): Promise<void> {
    const acp = this._acp;
    if (!acp || !this._subagents) throw new Error('no_live_query');
    this._subagents.cancel(taskId, (childId) => {
      acp.notify('session/cancel', { sessionId: childId });
    });
  }

  private _onAcpPermissionRequest(params: Record<string, unknown>, reply: (decision: unknown) => void): void {
    const options = (params.options ?? []) as AcpPermissionOption[];
    if (this._interactionMode === 'bypass' || this._interactionMode === 'questions') {
      const allow = pickAcpAutoAllow(options);
      reply(allow ? permissionSelected(allow.optionId) : permissionCancelled());
      return;
    }
    const requestId = randomUUID();
    const toolCall = params.toolCall as { title?: string } | undefined;
    this._pendingInteractions.set(requestId, reply);
    this._emit({
      type: 'interaction_request',
      payload: {
        requestId,
        kind: 'permission',
        prompt: String(params.description ?? toolCall?.title ?? 'The agent is requesting permission'),
        choices: formatAcpPermissionChoices(options),
        allowFreeText: false,
      },
    });
    this._emit({ type: 'status', payload: { status: 'waiting' } });
  }

  respondToInteraction(requestId: string, response: { selection: string[]; text?: string }): void {
    const reply = this._pendingInteractions.get(requestId);
    if (!reply) return;
    this._pendingInteractions.delete(requestId);
    this._emit({
      type: 'interaction_resolved',
      payload: { requestId, selection: response.selection, text: response.text, resolution: 'answered' },
    });
    this._emit({ type: 'status', payload: { status: 'running' } });
    const chosen = response.selection[0];
    reply(chosen ? permissionSelected(chosen) : permissionCancelled());
  }

  getLiveContextWindowUsage(): { contextWindowPct?: number } {
    const pct = this._lastUsage.used !== undefined
      ? computeContextWindowPct(this._lastUsage.used, this._lastUsage.size)
      : undefined;
    return pct !== undefined ? { contextWindowPct: pct } : {};
  }

  private _spawnAndDrainJson(args: string[]): Promise<void> {
    this._emit({ type: 'status', payload: { status: 'running' } });
    this._explicitFinish = false;
    this._usage = {};

    const extraEnv: NodeJS.ProcessEnv = {};
    if (!this._trustRepoConfig) {
      extraEnv.OPENCODE_DISABLE_PROJECT_CONFIG = '1';
      extraEnv.KILO_DISABLE_PROJECT_CONFIG = '1';
    }
    const child = this._spawnFn(this._bin, args, { cwd: this._cwd || undefined, env: extraEnv });
    this._child = child;

    // Write stdin end immediately — opencode reads prompt from args, not stdin
    if (child.stdin) {
      child.stdin.on('error', () => {}); // async EPIPE must not crash the server
      child.stdin.end();
    }

    // Capture stderr into a bounded tail. Still drains the pipe (so the 64 KB
    // buffer cannot fill and block the child), but keeps the tail for the
    // failure path in the close handler instead of discarding it.
    const STDERR_TAIL_LIMIT = 8 * 1024;
    let stderrTail = '';
    let framesSeen = 0;
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
    });

    const rl = createInterface({ input: child.stdout! });

    let _permissionBlockEmitted = false;
    rl.on('line', (line) => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(line) as Record<string, unknown>;
      } catch {
        const permMsg = detectPermissionBlock(line);
        if (permMsg && !_permissionBlockEmitted) {
          _permissionBlockEmitted = true;
          this._emit({ type: 'error', payload: { message: permMsg } });
        }
        return; // ignore non-JSON lines (banner text, etc.)
      }
      framesSeen++;

      // Capture native session id from any frame that carries it
      const sid = safeNativeSessionId(frame.sessionID);
      if (sid && !this._nativeSessionId) {
        this._nativeSessionId = sid;
      }

      // Accumulate usage tokens across steps
      const usageFields = usageFromOpenCodeFrame(frame);
      if (usageFields.inputTokens !== undefined) {
        this._usage.inputTokens = (this._usage.inputTokens ?? 0) + usageFields.inputTokens;
      }
      if (usageFields.outputTokens !== undefined) {
        this._usage.outputTokens = (this._usage.outputTokens ?? 0) + usageFields.outputTokens;
      }
      if (usageFields.cacheReadTokens !== undefined) {
        this._usage.cacheReadTokens = (this._usage.cacheReadTokens ?? 0) + usageFields.cacheReadTokens;
      }
      if (usageFields.cacheCreationTokens !== undefined) {
        this._usage.cacheCreationTokens = (this._usage.cacheCreationTokens ?? 0) + usageFields.cacheCreationTokens;
      }
      if (usageFields.costUsd !== undefined) {
        this._usage.costUsd = (this._usage.costUsd ?? 0) + usageFields.costUsd;
      }

      const partials = mapOpenCodeEvent(frame);
      for (const partial of partials) {
        // Track whether mapper produced an explicit done/finish status
        if (
          partial.type === 'status' &&
          (partial as { type: 'status'; payload: { status: string } }).payload.status === 'done'
        ) {
          this._explicitFinish = true;
          this._emit({
            ...partial,
            payload: {
              ...partial.payload,
              ...this._usage,
            },
          });
        } else {
          this._emit(partial);
        }
      }
    });

    return new Promise<void>((resolve) => {
      child.on('error', (err) => {
        this._emit({ type: 'error', payload: { message: err.message } });
        this._emit({ type: 'status', payload: { status: 'error' } });
        this._emitter.emit('end');
        resolve();
      });

      child.on('close', (code) => {
        rl.close();
        // Fail loudly when the binary died without producing a single JSON
        // frame: surface the captured stderr tail instead of the historical
        // fake empty done. Signal kills (code === null, e.g. stop()/
        // interrupt) keep the legacy fallback path.
        const failedWithoutFrames = typeof code === 'number' && code !== 0 && framesSeen === 0;
        if (failedWithoutFrames) {
          const tail = stderrTail.trim();
          const message = `${this._label} exited with code ${code} without producing any output`
            + (tail ? `; stderr tail:\n${tail}` : '; no stderr output was captured.');
          this._emit({ type: 'error', payload: { message } });
          this._emit({ type: 'status', payload: { status: 'error' } });
        } else if (!this._explicitFinish) {
          // Emit a final message marker and done status if the binary did not
          // produce an explicit finish event (most common path today).
          this._emit({ type: 'message', payload: { chunk: '', final: true } });
          this._emit({ type: 'status', payload: { status: 'done', ...this._usage } });
        }
        this._emitter.emit('end');
        this._child = null;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (this._transport === 'acp') {
      this._accepting = false;
      try {
        for (const [requestId, reply] of this._pendingInteractions) {
          this._emit({ type: 'interaction_resolved', payload: { requestId, selection: [], resolution: 'auto' } });
          reply(permissionCancelled());
        }
        this._pendingInteractions.clear();
        this._subagents?.close();
        this._subagents = null;
        this._childSessions?.close();
        this._childSessions = null;
        if (this._acp && this._nativeSessionId) {
          this._acp.notify('session/cancel', { sessionId: this._nativeSessionId });
        }
        this._emit({ type: 'status', payload: { status: 'idle' } });
      } finally {
        this._acp?.kill();
        this._acp = null;
      }
      this._emitter.emit('end');
      return;
    }

    try {
      // Sandboxed: signal the inner CLI before bwrap so session state can flush.
      // Unsandboxed: process-group SIGTERM (detached leader).
      termChildProcess(this._child, { group: true });
      this._emit({ type: 'status', payload: { status: 'idle' } });
    } finally {
      this._child = null;
    }
    // Defensive: emit 'end' so sessionManager's once('end') cleanup fires
    // immediately. The subprocess close handler may emit again later — the
    // once listener makes the duplicate a no-op.
    this._emitter.emit('end');
  }

  async listModels(): Promise<ModelDescriptor[]> {
    let stdout: string;
    try {
      const result = await execAsync(`${this._bin} models`, {
        timeout: 25_000,
        maxBuffer: 16 << 20,
      });
      stdout = result.stdout;
    } catch {
      return [];
    }

    return stdout
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .map((line) => {
        const slashIdx = line.indexOf('/');
        const provider = slashIdx !== -1 ? line.slice(0, slashIdx) : line;
        const lowerLine = line.toLowerCase();
        const vision = lowerLine.includes('claude') || lowerLine.includes('gpt') || lowerLine.includes('gemini');
        return {
          name: line,
          label: `${this._label} · ${line}`,
          provider,
          vision,
          steer: true,
        } satisfies ModelDescriptor;
      });
  }

  async listCommands(): Promise<CommandDescriptor[]> {
    const configRoot = this._configDir;
    // Deduped across dirs, first occurrence wins: config-dir skills first,
    // then any adapter-specific skillDirs (kilo: ~/.kilo/skills, ~/.agents/skills).
    const skills = scanSkillDirs([join(configRoot, 'skills'), ...this._skillDirs.map((d) => join(d))]);
    const templates = scanCommandTemplateDir(join(configRoot, 'command'));
    const seen = new Set<string>();
    const out: CommandDescriptor[] = [];
    for (const cmd of [...skills, ...templates]) {
      if (seen.has(cmd.name)) continue;
      seen.add(cmd.name);
      out.push(cmd);
    }
    return out;
  }

  async listSessions(): Promise<{ id: string; summary: string; createdAt?: number }[]> {
    // ponytail: read directly from the native SQLite store. The CLI filters by
    // cwd (both opencode and kilo), hiding Tierwyn-spawned sessions and breaking
    // isNativeSessionAvailable + the resume badge. DB query bypasses the filter
    // uniformly across both binaries (no flag divergence).
    let db: ReturnType<typeof openAgentSqliteReadonly>;
    try {
      db = openAgentSqliteReadonly(this._dbPath);
    } catch {
      return [];
    }
    try {
      const rows = db
        .prepare('SELECT id, title, time_created FROM session ORDER BY time_created DESC LIMIT 200')
        .all() as { id: string; title: string | null; time_created: number | null }[];
      return rows.map((r) => ({
        id: r.id,
        summary: r.title ?? '',
        createdAt: r.time_created ?? undefined,
      }));
    } finally {
      db.close();
    }
  }

  async loadSession(id: string): Promise<void> {
    this._resumeSessionId = safeNativeSessionId(id) ?? '';
  }

  /**
   * Best-effort: returns true if the given session id appears in `opencode session list` output.
   * This spawns a subprocess on every call, so callers should avoid hot-path usage.
   */
  async isNativeSessionAvailable(id: string): Promise<boolean> {
    if (!id) return false;
    try {
      const sessions = await this.listSessions();
      return sessions.some((s) => s.id === id);
    } catch {
      return false;
    }
  }

  /** Read-only access to the native session id captured during the last sendPrompt. */
  get nativeSessionId(): string {
    return this._nativeSessionId;
  }
}
