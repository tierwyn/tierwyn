import { EventEmitter } from 'events';
import { execFile, spawn, type ChildProcess } from 'child_process';
import { buildChildEnv } from '../../childEnv.js';
import { safeNativeSessionId } from '../sessionId.js';
import { promisify } from 'util';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { randomUUID } from 'crypto';
import type {
  AgentAdapter, SessionConfig, Attachment, NormalisedEvent, ModelDescriptor, CommandDescriptor,
  EffortLevel, PromptOptions, InteractionMode, McpLiveStatus,
} from '@tierwyn/shared';
import type { ResolvedMcpServer } from '@tierwyn/shared';
import { acpMcpCaps, toAcpMcpServers } from '../../mcp/inject.js';
import { recordAcpMcpCaps } from '../../mcp/resolve.js';
import { clampEffort, sanitisePromptOptions } from '@tierwyn/shared';
import { AcpClient, permissionCancelled, permissionSelected } from './acp.js';
import { mapAcpUpdate, mapKiroVendor, mapKiroMcpStatus, detectKiroEngine, resolveKiroConfigId } from './mapping.js';
import { ACP_CLIENT_CAPABILITIES, AcpSubagentTracker } from '../acp/subagents.js';
import { listKiroModels } from './models.js';
import { readProfiles } from '../../profiles.js';
import { withImagePathRefs } from '../../imageHelper.js';
import { dbPathFromEnv } from '../../config/env.js';

type SpawnFn = (cmd: string, args: string[], opts: { cwd?: string; detached?: boolean }) => ChildProcess;
type ExecFileFn = (
  bin: string,
  args: readonly string[],
  opts?: { timeout?: number; maxBuffer?: number },
) => Promise<{ stdout: string | Buffer; stderr?: string | Buffer }>;

const execFileDefault = promisify(execFile) as ExecFileFn;
const ACP_PROTOCOL_VERSION = 1;
const BYPASS_MODE_CANDIDATES = ['bypass', 'trust', 'trust_all', 'yolo'] as const;

function isMethodNotFound(err: unknown): boolean {
  if (err && typeof err === 'object' && (err as { code?: unknown }).code === -32601) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /method not found|-32601/i.test(msg);
}

function kiroModelsCachePath(): string {
  const dbPath = dbPathFromEnv();
  return join(dirname(dbPath), 'kiro-models.json');
}

/** Merge command lists from the two delivery paths (`session/update`
 *  `available_commands_update` and `_kiro.dev/commands/available`):
 *  union by name, later payload wins on conflict, stable order. */
function mergeCommands(
  existing: CommandDescriptor[],
  incoming: CommandDescriptor[],
): CommandDescriptor[] {
  const byName = new Map(existing.map((c) => [c.name, c]));
  for (const c of incoming) byName.set(c.name, c);
  return [...byName.values()];
}

interface KiroPermissionOption {
  optionId: string;
  kind?: string;
  label?: string;
  name?: string;
  _meta?: { kiro?: { consent?: unknown } };
}

function extractKiroConsentMeta(
  optionId: string,
  options: readonly KiroPermissionOption[],
  params: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const selected = options.find((o) => o.optionId === optionId);
  const optConsent = selected?._meta?.kiro?.consent;
  if (optConsent !== undefined) {
    return { kiro: { consent: optConsent } };
  }

  const reqMeta = params._meta as { kiro?: { consent?: unknown } } | undefined;
  const reqConsent = reqMeta?.kiro?.consent;
  if (!reqConsent || typeof reqConsent !== 'object') return undefined;

  const consentRec = reqConsent as Record<string, unknown>;
  if (Array.isArray(consentRec.choices)) {
    const matched = consentRec.choices.find(
      (c): c is Record<string, unknown> =>
        Boolean(c && typeof c === 'object' && (c as { optionId?: unknown }).optionId === optionId),
    );
    if (!matched) return undefined;
    const payload = matched.consent !== undefined ? matched.consent : matched;
    return { kiro: { consent: payload } };
  }

  const kind = (selected?.kind ?? '').toLowerCase();
  const isAllow = kind.includes('allow') || (!kind && optionId.toLowerCase().includes('allow'));
  return isAllow ? { kiro: { consent: reqConsent } } : undefined;
}

function pickKiroAutoAllow(options: readonly KiroPermissionOption[]): KiroPermissionOption | undefined {
  return (
    options.find((o) => o.kind === 'allow_once') ??
    options.find((o) => o.kind === 'allow_session') ??
    options.find((o) => (o.kind ?? '').includes('allow')) ??
    options[0]
  );
}

export class KiroAdapter implements AgentAdapter {
  private _emitter = new EventEmitter();
  private _acp: AcpClient | null = null;
  private _sessionId = '';
  private _nativeSessionId = '';
  private _resumeSessionId = '';
  private _model = '';
  private _cwd = '';
  private _seq = 0;
  private _effort?: EffortLevel;
  /** Effort currently applied to the live ACP session. */
  private _appliedEffort?: EffortLevel;
  /** Session-level trustAllTools option (auto-approves in _onAcpPermissionRequest). */
  private _trustAllTools = false;
  /** Per-turn trustAllTools override from sendPrompt options. */
  private _turnTrustAllTools = false;
  private _engine: 'v2' | 'v3' = 'v3';
  private _modelConfigId = 'model';
  private _effortConfigId = 'effortLevel';
  private _availableModeIds = new Set<string>();
  private _defaultModeId: string | undefined;
  private _activeModeId: string | undefined;
  private _accepting = false;
  private _sawMessageChunk = false;
  private _commands: CommandDescriptor[] = [];
  private _usage: Partial<Extract<NormalisedEvent, { type: 'status' }>['payload']> = {};
  private _contextPct: number | undefined;
  private _pendingInteractions = new Map<string, { select: (optionId: string) => void; cancel: () => void }>();
  private _getNextSteer?: () => Promise<{ text: string; attachments?: Attachment[] } | null>;
  /** Soft-yield flag set by interruptTurn(); sendPrompt treats cancel as done + steer. */
  private _turnInterrupted = false;
  private _subagents: AcpSubagentTracker | null = null;
  /** Latest `_kiro/mcp/status` snapshot for `mcpStatus()`. */
  private _mcpStatus: McpLiveStatus[] = [];
  /** Registry server ids injected into the current session (tagged `tierwyn` in `mcpStatus()`). */
  private _injectedMcpNames = new Set<string>();

  private readonly _bin: string;
  readonly _spawn: SpawnFn;
  private readonly _spawnFn: SpawnFn;
  private readonly _execFileFn: ExecFileFn;
  private _interactionMode: InteractionMode;
  private readonly _kiroHome: string;

  constructor(opts: {
    bin?: string;
    spawn?: SpawnFn;
    spawnFn?: SpawnFn;
    execFileFn?: ExecFileFn;
    interactionMode?: 'bypass' | 'questions' | 'prompt';
    kiroHome?: string;
  } = {}) {
    this._bin = opts.bin ?? 'kiro-cli';
    const inner = opts.spawn ?? opts.spawnFn ?? spawn;
    this._spawn = (c, a, o) => inner(c, a, { ...o, stdio: ['pipe', 'pipe', 'pipe'], env: buildChildEnv(undefined, undefined, 'kiro'), detached: true });
    this._spawnFn = this._spawn;
    this._execFileFn = opts.execFileFn ?? execFileDefault;
    this._interactionMode = opts.interactionMode ?? 'bypass';
    this._kiroHome = opts.kiroHome ?? join(homedir(), '.kiro');
  }

  async setPermissionMode(mode: InteractionMode): Promise<void> {
    this._interactionMode = mode;
    await this._syncModeForPermissions();
  }

  private _recordModes(modes: unknown): void {
    this._availableModeIds.clear();
    this._defaultModeId = undefined;
    this._activeModeId = undefined;
    if (!modes || typeof modes !== 'object') return;
    const m = modes as { currentModeId?: unknown; availableModes?: unknown };
    if (typeof m.currentModeId === 'string' && m.currentModeId) {
      this._defaultModeId = m.currentModeId;
      this._activeModeId = m.currentModeId;
    }
    if (Array.isArray(m.availableModes)) {
      for (const entry of m.availableModes) {
        if (entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'string') {
          this._availableModeIds.add((entry as { id: string }).id);
        }
      }
    }
  }

  private async _syncModeForPermissions(): Promise<void> {
    if (this._engine !== 'v3' || !this._acp || !this._nativeSessionId || this._availableModeIds.size === 0) return;
    const shouldTrust =
      this._interactionMode === 'bypass' ||
      this._interactionMode === 'questions' ||
      this._trustAllTools ||
      this._turnTrustAllTools;

    let targetMode: string | undefined;
    if (shouldTrust) {
      targetMode = BYPASS_MODE_CANDIDATES.find((id) => this._availableModeIds.has(id));
    } else if (this._defaultModeId && this._availableModeIds.has(this._defaultModeId)) {
      targetMode = this._defaultModeId;
    }

    if (!targetMode || targetMode === this._activeModeId) return;
    try {
      await this._acp.request('session/set_mode', {
        sessionId: this._nativeSessionId,
        modeId: targetMode,
      });
      this._activeModeId = targetMode;
    } catch {
      // Non-fatal: _onAcpPermissionRequest still enforces trustAllTools / interactionMode.
    }
  }

  streamEvents(): EventEmitter { return this._emitter; }

  private _emit(event: Omit<NormalisedEvent, 'sessionId' | 'seq' | 'ts'>): void {
    this._emitter.emit('event', {
      ...event, sessionId: this._sessionId, seq: ++this._seq, ts: Date.now(),
    } as NormalisedEvent);
  }

  private _donePayload(): Extract<NormalisedEvent, { type: 'status' }>['payload'] {
    return {
      status: 'done',
      ...this._usage,
      ...(this._contextPct !== undefined ? { contextWindowPct: this._contextPct } : {}),
    };
  }

  /** Registry MCP for the main session (one-shot paths keep `mcpServers: []`). */
  private _mcpServers: ResolvedMcpServer[] = [];

  async start(config: SessionConfig): Promise<void> {
    this._mcpServers = config.textOnly ? [] : (config.mcpServers ?? []);
    this._injectedMcpNames = new Set(this._mcpServers.map((s) => s.id));
    this._mcpStatus = [];
    this._sessionId = config.sessionId;
    this._model = config.model;
    this._cwd = config.cwd ?? '';
    this._resumeSessionId = safeNativeSessionId(config.nativeSessionId) ?? '';
    this._nativeSessionId = '';
    this._seq = 0;
    this._accepting = false;
    this._sawMessageChunk = false;
    this._usage = {};
    this._contextPct = undefined;
    this._commands = [];
    this._pendingInteractions.clear();
    this._getNextSteer = config.getNextSteer;
    this._effort = clampEffort('kiro', config.effort);
    // trustAllTools is per-turn only (applied in sendPrompt and cleared in finally);
    // never persist it from start() or it leaks into queued follow-ups / subagent_notify.
    this._trustAllTools = false;
    this._turnTrustAllTools = false;
    this._engine = 'v3';
    this._modelConfigId = 'model';
    this._effortConfigId = 'effortLevel';
    this._availableModeIds.clear();
    this._defaultModeId = undefined;
    this._activeModeId = undefined;
    await this._connectAcp(this._effort);
  }

  private async _connectAcp(effort: EffortLevel | undefined, resumeOverride?: string): Promise<void> {
    const acp = new AcpClient({
      spawnFn: this._spawnFn, bin: this._bin,
      onRequest: (method, params, reply) => {
        if (method === 'session/request_permission') {
          this._onAcpPermissionRequest(params, reply);
        } else {
          reply({});
        }
      },
    });
    this._acp = acp;
    this._appliedEffort = effort;
    this._mcpStatus = [];
    this._subagents?.close();
    this._subagents = new AcpSubagentTracker({
      emit: (ev) => this._emit(ev),
    });

    acp.on('notification', ({ method, params }: { method: string; params: Record<string, unknown> }) => {
      if (method === '_kiro/mcp/status') {
        this._mcpStatus = mapKiroMcpStatus(params, this._injectedMcpNames);
        return;
      }
      if (method.startsWith('_kiro.dev/')) {
        if (this._engine !== 'v2') return;
        const vendor = mapKiroVendor(method, params);
        if (vendor.commands) this._commands = mergeCommands(this._commands, vendor.commands);
        if (vendor.contextPct !== undefined) this._contextPct = vendor.contextPct;
        if (vendor.status?.type === 'status' && typeof vendor.status.payload.costUsd === 'number') {
          this._usage.costUsd = vendor.status.payload.costUsd;
        }
        return;
      }
      if (method !== 'session/update') return;
      const update = (params.update ?? {}) as Record<string, unknown>;
      const variant = update.sessionUpdate as string | undefined;

      if (variant === 'config_option_update') {
        if (Array.isArray(update.configOptions)) {
          this._modelConfigId = resolveKiroConfigId(update.configOptions, 'model');
          this._effortConfigId = resolveKiroConfigId(update.configOptions, 'effort');
        }
        return;
      }
      if (variant === 'available_commands_update') {
        const cmds = (update.availableCommands ?? []) as Array<{ name?: string; description?: string }>;
        const mapped = cmds
          .filter((c) => c.name)
          .map((c) => {
            const name = String(c.name).replace(/^\//, '');
            return { name, label: name, description: c.description ?? '', sourceDetail: 'builtin' as const };
          });
        this._commands = mergeCommands(this._commands, mapped);
        return;
      }
      if (this._accepting) {
        if (this._subagents?.observe(update)) return;
        for (const partial of mapAcpUpdate(update)) {
          if (partial.type === 'message' && partial.payload.chunk) this._sawMessageChunk = true;
          this._emit(partial);
        }
      }
    });

    acp.on('error', (err: Error) => {
      this._emit({ type: 'error', payload: { message: err.message } });
      this._emit({ type: 'status', payload: { status: 'error' } });
      this._emitter.emit('end');
    });

    // Do not pass --effort or --trust-all-tools on argv: those are V2-only flags
    // that pin kiro-cli to the legacy V2 engine (and are rejected by V3).
    acp.start({
      cwd: this._cwd || undefined,
      args: [],
    });

    const init = await acp.request<{ agentCapabilities?: { loadSession?: boolean } }>('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: ACP_CLIENT_CAPABILITIES,
    });
    // No `initialized` notification — kiro replies Method not found.

    const cwd = this._cwd || process.cwd();
    const canLoad = Boolean(init.agentCapabilities?.loadSession);
    // Registry MCP: literal values over stdin (not argv). http/sse only where advertised (V6).
    const mcpCaps = acpMcpCaps(init);
    recordAcpMcpCaps('kiro', mcpCaps);
    const mcpServers = toAcpMcpServers(this._mcpServers, mcpCaps);
    const resume = resumeOverride ?? this._resumeSessionId;
    let sessionResult: Record<string, unknown> = {};
    if (resume && canLoad) {
      // kiro-cli deserialises mcpServers as Vec<McpServer>, NOT a map. A map ({} or
      // {name:{...}}) kills the ACP connection with a parse error. Always [].
      const loaded = await acp.request<Record<string, unknown>>('session/load', { sessionId: resume, cwd, mcpServers });
      this._nativeSessionId = resume;
      sessionResult = loaded ?? {};
    } else {
      // kiro-cli deserialises mcpServers as Vec<McpServer>, NOT a map. A map ({} or
      // {name:{...}}) kills the ACP connection with a parse error. Always [].
      const kiroMeta: Record<string, unknown> = {
        ...(this._model ? { modelId: this._model } : {}),
        ...(effort ? { effortLevel: effort } : {}),
      };
      const created = await acp.request<{ sessionId: string } & Record<string, unknown>>('session/new', {
        cwd,
        mcpServers,
        _meta: { kiro: kiroMeta },
      });
      this._nativeSessionId = safeNativeSessionId(created.sessionId) ?? '';
      sessionResult = created ?? {};
    }

    this._engine = detectKiroEngine(init as Record<string, unknown>, sessionResult);
    this._modelConfigId = resolveKiroConfigId(sessionResult.configOptions, 'model');
    this._effortConfigId = resolveKiroConfigId(sessionResult.configOptions, 'effort');
    this._recordModes(sessionResult.modes);

    // session/load leaves the model unset; without setting model the next prompt
    // can resolve with zero chunks. `auto` is a real kiro model id, not a sentinel.
    if (this._nativeSessionId) {
      if (this._engine === 'v3') {
        if (this._model) {
          try {
            await acp.request('session/set_config_option', {
              sessionId: this._nativeSessionId,
              configId: this._modelConfigId,
              value: this._model,
            });
          } catch (err) {
            if (isMethodNotFound(err)) {
              this._engine = 'v2';
              await acp.request('session/set_model', {
                sessionId: this._nativeSessionId,
                modelId: this._model,
              });
            } else {
              throw err;
            }
          }
        }
        if (effort && this._engine === 'v3') {
          try {
            await acp.request('session/set_config_option', {
              sessionId: this._nativeSessionId,
              configId: this._effortConfigId,
              value: effort,
            });
          } catch (err) {
            if (isMethodNotFound(err)) {
              this._engine = 'v2';
            } else {
              throw err;
            }
          }
        }
      } else if (this._model) {
        await acp.request('session/set_model', {
          sessionId: this._nativeSessionId,
          modelId: this._model,
        });
      }
    }

    await this._syncModeForPermissions();
  }

  private _turnEffort(options?: PromptOptions): EffortLevel | undefined {
    const raw = sanitisePromptOptions('kiro', options)?.effort;
    if (typeof raw === 'string') return clampEffort('kiro', raw as EffortLevel);
    return this._effort;
  }

  private async _ensureEffort(options?: PromptOptions): Promise<void> {
    const next = this._turnEffort(options);
    if (next === this._appliedEffort) return;
    if (this._engine === 'v3' && this._acp && this._nativeSessionId && next) {
      try {
        await this._acp.request('session/set_config_option', {
          sessionId: this._nativeSessionId,
          configId: this._effortConfigId,
          value: next,
        });
      } catch (err) {
        if (isMethodNotFound(err)) {
          this._engine = 'v2';
        } else {
          throw err;
        }
      }
    }
    this._appliedEffort = next;
  }

  async sendPrompt(text: string, attachments?: Attachment[], _model?: string, _effort?: EffortLevel, options?: PromptOptions): Promise<void> {
    const turnOpts = sanitisePromptOptions('kiro', options);
    this._turnTrustAllTools = turnOpts?.trustAllTools === true;
    await this._ensureEffort(options);
    await this._syncModeForPermissions();
    const acp = this._acp;
    if (!acp) throw new Error('KiroAdapter.sendPrompt called before start()');

    this._accepting = true;
    this._turnInterrupted = false;
    this._sawMessageChunk = false;
    // status:running fires here, after nativeSessionId is set in start(), so
    // sessionManager persists the native id (sessionManager.ts:139-140).
    this._emit({ type: 'status', payload: { status: 'running' } });

    let errored = false;
    let interrupted = false;
    try {
      const result = await acp.request<{ stopReason?: string }>('session/prompt', {
        sessionId: this._nativeSessionId,
        prompt: [{ type: 'text', text: withImagePathRefs(text, attachments) }],
      });
      const reason = (result?.stopReason ?? '').toLowerCase();
      if (this._turnInterrupted || reason === 'cancelled') interrupted = true;
    } catch (err) {
      if (this._turnInterrupted) {
        interrupted = true;
      } else {
        errored = true;
        this._emit({ type: 'error', payload: { message: err instanceof Error ? err.message : String(err) } });
        this._emit({ type: 'status', payload: { status: 'error' } });
      }
    } finally {
      this._turnInterrupted = false;
      this._turnTrustAllTools = false;
      await this._syncModeForPermissions().catch(() => {});
    }

    if (!errored) {
      if (!interrupted && !this._sawMessageChunk) {
        errored = true;
        this._emit({
          type: 'error',
          payload: {
            message: `Kiro returned no output (model: ${this._model || 'unset'}). `
              + 'Check the model id against `kiro-cli chat --list-models`.',
          },
        });
        this._emit({ type: 'status', payload: { status: 'error' } });
      } else {
        this._emit({ type: 'message', payload: { chunk: '', final: true } });
        this._emit({ type: 'status', payload: this._donePayload() });
      }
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
        this._sawMessageChunk = false;
        this._emit({ type: 'status', payload: { status: 'running' } });
        await acp.request('session/prompt', {
          sessionId: this._nativeSessionId,
          prompt: [{ type: 'text', text: withImagePathRefs(next.text, next.attachments) }],
        });
        if (!this._sawMessageChunk) {
          this._emit({ type: 'error', payload: { message: 'Kiro returned no output on steer follow-up.' } });
          this._emit({ type: 'status', payload: { status: 'error' } });
          break;
        }
        this._emit({ type: 'message', payload: { chunk: '', final: true } });
        this._emit({ type: 'status', payload: this._donePayload() });
      } catch (err) {
        this._emit({ type: 'error', payload: { message: err instanceof Error ? err.message : String(err) } });
        this._emit({ type: 'status', payload: { status: 'error' } });
        break;
      }
    }
    this._emitter.emit('end');
  }

  /** Soft-end the live prompt (session/cancel) without killing the ACP process.
   *  Lets SessionManager yield mid-turn when a sourced notify is queued. */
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

  /** Live MCP server status from the latest Kiro V3 `_kiro/mcp/status` snapshot. */
  async mcpStatus(): Promise<McpLiveStatus[]> {
    if (!this._acp) throw new Error('no_live_query');
    return this._mcpStatus.map((row) => ({ ...row }));
  }

  private _onAcpPermissionRequest(params: Record<string, unknown>, reply: (decision: unknown) => void): void {
    // params._meta.trustOptions (path/command scoping) is richer than hermes;
    // read and ignored for MVP — surfacing it needs a UI change, not an adapter change.
    void (params._meta as { trustOptions?: unknown } | undefined)?.trustOptions;

    const options = (params.options ?? []) as KiroPermissionOption[];

    // questions has no AskUserQuestion here — every ACP permission is a tool gate, so auto-allow like bypass.
    // trustAllTools (session-level or per-turn) also auto-approves without respawning.
    if (
      this._interactionMode === 'bypass' ||
      this._interactionMode === 'questions' ||
      this._trustAllTools ||
      this._turnTrustAllTools
    ) {
      const allow = pickKiroAutoAllow(options);
      if (!allow) {
        reply(permissionCancelled());
        return;
      }
      const consentMeta = extractKiroConsentMeta(allow.optionId, options, params);
      reply(permissionSelected(allow.optionId, consentMeta));
      return;
    }
    const requestId = randomUUID();
    this._pendingInteractions.set(requestId, {
      select: (optionId) => {
        const consentMeta = extractKiroConsentMeta(optionId, options, params);
        reply(permissionSelected(optionId, consentMeta));
      },
      cancel: () => reply(permissionCancelled()),
    });
    this._emit({
      type: 'interaction_request',
      payload: {
        requestId,
        kind: 'permission',
        prompt: String(params.description ?? 'The agent is requesting permission'),
        choices: options.map((o) => ({ id: o.optionId, label: o.label ?? o.name ?? o.kind ?? o.optionId })),
        allowFreeText: false,
      },
    });
    this._emit({ type: 'status', payload: { status: 'waiting' } });
  }

  respondToInteraction(requestId: string, response: { selection: string[]; text?: string }): void {
    const pending = this._pendingInteractions.get(requestId);
    if (!pending) return;
    this._pendingInteractions.delete(requestId);
    this._emit({
      type: 'interaction_resolved',
      payload: { requestId, selection: response.selection, text: response.text, resolution: 'answered' },
    });
    this._emit({ type: 'status', payload: { status: 'running' } });
    pending.select(response.selection[0] ?? '');
  }

  async stop(): Promise<void> {
    try {
      for (const [requestId, pending] of this._pendingInteractions) {
        this._emit({ type: 'interaction_resolved', payload: { requestId, selection: [], resolution: 'auto' } });
        pending.cancel();
      }
      this._pendingInteractions.clear();
      this._subagents?.close();
      this._subagents = null;
      this._acp?.notify('session/cancel', { sessionId: this._nativeSessionId });
      this._emit({ type: 'status', payload: { status: 'idle' } });
    } finally {
      this._acp?.kill();
      this._acp = null;
    }
    this._emitter.emit('end');
  }

  async listModels(): Promise<ModelDescriptor[]> {
    const models = await listKiroModels({
      bin: this._bin,
      cachePath: kiroModelsCachePath(),
      execFileFn: this._execFileFn,
    });
    if (models.length > 0) return models;
    return readProfiles()
      .filter((p) => p.agentType === 'kiro')
      .map((p) => ({
        name: p.model,
        label: p.label,
        provider: p.provider,
        vision: p.vision,
        steer: p.steer,
        contextWindow: p.contextWindow,
      }));
  }

  async listCommands(): Promise<CommandDescriptor[]> {
    return this._commands;
  }

  async runCommand(name: string, args?: string, options?: PromptOptions): Promise<void> {
    const prefix = `/${name}`;
    await this.sendPrompt(args?.trim() ? `${prefix} ${args}` : prefix, undefined, undefined, undefined, options);
  }

  async listSessions(): Promise<{ id: string; summary: string; createdAt?: number }[]> {
    try {
      const { stdout } = await this._execFileFn(
        this._bin, ['chat', '--list-sessions', '--format', 'json'],
        { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
      );
      const raw = JSON.parse(typeof stdout === 'string' ? stdout : String(stdout)) as unknown;
      const envelopes = Array.isArray(raw) ? raw : [];
      const out: { id: string; summary: string; createdAt?: number }[] = [];
      for (const env of envelopes) {
        if (!env || typeof env !== 'object') continue;
        const sessions = (env as { sessions?: unknown }).sessions;
        if (!Array.isArray(sessions)) continue;
        for (const s of sessions) {
          if (!s || typeof s !== 'object') continue;
          const rec = s as Record<string, unknown>;
          if (typeof rec.sessionId !== 'string' || !rec.sessionId) continue;
          const createdAt = Date.parse(String(rec.updatedAt ?? ''));
          out.push({
            id: rec.sessionId,
            summary: typeof rec.title === 'string' && rec.title ? rec.title : '(untitled)',
            ...(Number.isFinite(createdAt) ? { createdAt } : {}),
          });
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  async loadSession(id: string): Promise<void> {
    this._resumeSessionId = safeNativeSessionId(id) ?? '';
  }

  async isNativeSessionAvailable(nativeSessionId: string): Promise<boolean> {
    if (!nativeSessionId) return false;
    try {
      return existsSync(join(this._kiroHome, 'sessions', 'cli', `${nativeSessionId}.json`));
    } catch {
      return false;
    }
  }

  getLiveContextWindowUsage(): { contextWindowPct?: number } {
    return this._contextPct !== undefined ? { contextWindowPct: this._contextPct } : {};
  }

  get nativeSessionId(): string { return this._nativeSessionId || this._resumeSessionId; }
}
