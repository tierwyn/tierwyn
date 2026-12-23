import { EventEmitter } from 'events';
import { existsSync, readdirSync, promises as fsp } from 'fs';
import { join, isAbsolute } from 'path';
import { homedir } from 'os';
import { spawn } from 'child_process';
import { buildChildEnv } from '../../childEnv.js';
import type { ChildProcess } from 'child_process';
import type { AgentAdapter, SessionConfig, Attachment, NormalisedEvent, CompactionEvent, ModelDescriptor, CommandDescriptor, EffortLevel, InteractionMode, OneShotOpts, OneShotResult, OneShotMode, PromptOptions } from '@tierwyn/shared';
import { PiRpc } from './rpc.js';
import { mapPiEvent } from './mapping.js';
import { scanSkillDirs } from '../skillScan.js';
import { safePersistedNativeSessionId } from '../sessionId.js';
import { clampEffort } from '@tierwyn/shared';

type SpawnFn = (cmd: string, args: string[], opts: { cwd?: string }) => ChildProcess;

/** Parse a token-count string emitted by `pi --list-models` (e.g. "200K", "262.1K", "1M").
 *  Uses decimal multipliers (×1000 / ×1_000_000) to match pi's own formatter. */
function parseTokenCount(s: string): number {
  const m = /^([\d.]+)([KM]?)$/.exec(s.trim());
  if (!m) return 0;
  const n = parseFloat(m[1]);
  const mult = m[2] === 'K' ? 1_000 : m[2] === 'M' ? 1_000_000 : 1;
  return Math.round(n * mult);
}

/**
 * Parse the whitespace-aligned table emitted by `pi --list-models`:
 *   provider  model                   context  max-out  thinking  images
 *   lmstudio  google/gemma-4-12b      262.1K   16.4K    no        no
 *   zai       glm-5.2                 200K     131.1K   yes       no
 * Rows are split on 2+ space runs. `name` is encoded `provider/model` so the
 * existing `splitModel()` below can decode it into `--provider` / `--model` args.
 */
function parsePiModelsTable(stdout: string): ModelDescriptor[] {
  const lines = stdout.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];
  // Drop header line (defensive — match by column name, not position).
  if (/^provider\s+model\s+context/i.test(lines[0])) lines.shift();

  const out: ModelDescriptor[] = [];
  for (const line of lines) {
    const cols = line.trim().split(/\s{2,}/);
    if (cols.length < 6) continue;
    const [provider, model, ctxStr, _maxOut, thinking, images] = cols;
    out.push({
      name: `${provider}/${model}`,
      label: `Pi · ${model}`,
      provider,
      vision: images.toLowerCase() === 'yes',
      steer: true,
      contextWindow: parseTokenCount(ctxStr),
    });
  }
  return out;
}

/** Split a stored model name of form "provider/modelId" into its parts. */
function splitModel(model: string): { provider?: string; modelId: string } {
  const i = model.indexOf('/');
  if (i === -1) return { modelId: model };
  return { provider: model.slice(0, i), modelId: model.slice(i + 1) };
}

const PI_THINKING = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

type PiUsage = Partial<NonNullable<Extract<NormalisedEvent, { type: 'status' }>['payload']>>;

function toImages(attachments: Attachment[]) {
  return attachments
    .filter((a) => a.base64)
    .map((a) => ({ type: 'image' as const, data: a.base64, mimeType: a.mediaType }));
}

/** Append per-spawn Pi prompt-option flags after --model. */
export function appendPiPromptOptionArgs(args: string[], options?: PromptOptions | null, fallbackEffort?: EffortLevel): void {
  const thinking = options?.['thinking'];
  if (typeof thinking === 'string' && PI_THINKING.has(thinking)) {
    args.push('--thinking', thinking);
  } else if (fallbackEffort && clampEffort('pi', fallbackEffort)) {
    args.push('--thinking', fallbackEffort);
  }
  if (!options) return;
  const toolsProfile = options['toolsProfile'];
  if (toolsProfile === 'readOnly') args.push('--tools', 'read,grep,find,ls');
  else if (toolsProfile === 'none') args.push('--no-tools');
}

function piOptionsFingerprint(options?: PromptOptions | null, fallbackEffort?: EffortLevel): string {
  const args: string[] = [];
  appendPiPromptOptionArgs(args, options, fallbackEffort);
  return args.join('\0');
}

export class PiAdapter implements AgentAdapter {
  readonly oneShotModes: readonly OneShotMode[] = ['none', 'read_only'];
  private _emitter = new EventEmitter();
  private _rpc: PiRpc | null = null;
  private _readyPromise: Promise<void> | null = null;
  private _getNextSteer?: () => Promise<{ text: string; attachments?: Attachment[] } | null>;
  private _sessionId = '';
  private _nativeSessionId = '';
  private _resumeSessionPath = '';
  private _seq = 0;
  private _model = '';
  /** Tool-free, unsaved session (voice front, summariser). */
  private _textOnly = false;
  /** interruptTurn() was called during the current sendPrompt. */
  private _interrupted = false;
  private _textOnlySystemPrompt: string | undefined;
  private _sessionDir: string;
  private _cwd = '';
  private _endResolve: (() => void) | null = null;
  /** Set to true when agent_end arrives before sendPrompt registers _endResolve. */
  private _agentEnded = false;
  private _readyError: Error | null = null;
  /** True once any error event has fired during the current sendPrompt turn. */
  private _turnErrored = false;
  /** Error messages already emitted in the current turn — pi auto-retries failed
   *  turns up to 3 times (exponential backoff), so without dedupe the UI would
   *  see N copies of the same "429 ..." message per turn. */
  private _emittedErrorMessages = new Set<string>();
  private _openInteractions = new Set<string>();
  /** Fingerprint of argv option flags the current RPC was spawned with. */
  private _spawnedOptionsFp = '';
  private _steerLoopStarted = false;
  private _manualCompaction = false;
  private _compactionOpen = false;
  private _compactionReason: CompactionEvent['payload']['reason'] = 'manual';
  private _lastCompaction: CompactionEvent['payload'] | null = null;
  private _heldSteers: { text: string; attachments?: Attachment[] }[] = [];
  private _compactionWaiters: Array<() => void> = [];
  /** Set by compaction_end{willRetry}; settles when that retry run ends, pi exits, or stop(). */
  private _retryEnd: { promise: Promise<void>; resolve: () => void } | null = null;
  private _interactionMode: InteractionMode;
  private _effort: EffortLevel | undefined;
  readonly _spawn: SpawnFn;

  constructor(private opts: { spawn?: SpawnFn; spawnFn?: SpawnFn; bin?: string; sessionDir?: string; interactionMode?: InteractionMode } = {}) {
    this._interactionMode = opts.interactionMode ?? 'bypass';
    const inner = opts.spawn ?? opts.spawnFn ?? spawn;
    const defaultSpawn: SpawnFn = (c, a, o) => inner(c, a, { ...o, stdio: ['pipe', 'pipe', 'pipe'], env: buildChildEnv(undefined, undefined, 'pi') });
    this._spawn = defaultSpawn;
    this.opts = { ...opts, spawnFn: defaultSpawn };
    this._sessionDir = opts.sessionDir ?? join(homedir(), '.pi', 'agent', 'sessions');
  }

  streamEvents(): EventEmitter { return this._emitter; }

  private _emit(event: Omit<NormalisedEvent, 'sessionId' | 'seq' | 'ts'>): void {
    this._emitter.emit('event', { ...event, sessionId: this._sessionId, seq: ++this._seq, ts: Date.now() } as NormalisedEvent);
  }

  private _baseSpawnArgs(): string[] {
    const { provider, modelId } = splitModel(this._model);
    const args = this._textOnly ? [] : ['--session-dir', this._sessionDir];
    if (provider) args.push('--provider', provider);
    if (modelId) args.push('--model', modelId);
    if (this._textOnly) {
      args.push(
        '--no-tools', '--no-mcp', '--no-session', '--no-extensions', '--no-skills', '--no-themes',
        '--no-prompt-templates', '--no-context-files', '--thinking', 'off',
        '--append-system-prompt', '', // otherwise pi adds the operator's APPEND_SYSTEM.md
      );
      if (this._textOnlySystemPrompt) args.push('--system-prompt', this._textOnlySystemPrompt);
    }
    return args;
  }

  /** Spawn (or respawn) Pi RPC. Does not await ready — callers write the ready frame in tests first. */
  private _beginRpc(options?: PromptOptions | null): void {
    const args = this._baseSpawnArgs();
    // Prompt options could re-enable tools (`--tools`), so a textOnly session ignores them.
    if (!this._textOnly) appendPiPromptOptionArgs(args, options, this._effort);
    this._spawnedOptionsFp = piOptionsFingerprint(options, this._effort);

    const rpc = new PiRpc({ spawnFn: this.opts.spawnFn, bin: this.opts.bin });
    this._rpc = rpc;

    rpc.on('event', (frame: Record<string, unknown>) => this._onPiEvent(frame));
    rpc.on('error', (err: Error) => {
      this._emit({ type: 'error', payload: { message: err.message } });
      this._emit({ type: 'status', payload: { status: 'error' } });
      this._endResolve?.();
      this._emitter.emit('end');
    });
    rpc.on('exit', () => {
      this._abandonCompaction('failed', 'Compaction failed: pi exited');
      this._retryEnd?.resolve();
      this._endResolve?.();
    });

    rpc.start({ cwd: this._cwd || undefined, args });

    // Store the ready promise so sendPrompt can await it after the test writes the ready frame.
    // We do NOT await here so start() returns immediately and the caller can trigger side effects
    // (e.g. writing the ready frame in tests) before the promise chain proceeds.
    this._readyPromise = rpc.ready().then(async () => {
      const resume = this._nativeSessionId || this._resumeSessionPath;
      if (resume && existsSync(resume)) {
        await rpc.request({ type: 'switch_session', sessionPath: resume });
      }
      const state = await rpc.request({ type: 'get_state' });
      this._nativeSessionId = safePersistedNativeSessionId(state.data?.sessionFile) ?? '';
      if (!this._steerLoopStarted) {
        this._steerLoopStarted = true;
        void this._steerLoop();
      }
    }).catch((err: Error) => { this._readyError = err; });
  }

  async start(config: SessionConfig): Promise<void> {
    this._sessionId = config.sessionId;
    this._model = config.model;
    this._effort = config.effort;
    this._cwd = config.cwd ?? '';
    this._textOnly = config.textOnly === true;
    this._textOnlySystemPrompt = config.textOnlySystemPrompt;
    this._resumeSessionPath = this._textOnly ? '' : (safePersistedNativeSessionId(config.nativeSessionId) ?? '');
    this._seq = 0;
    this._agentEnded = false;
    this._endResolve = null;
    this._readyError = null;
    this._nativeSessionId = '';
    this._steerLoopStarted = false;
    this._manualCompaction = false;
    this._compactionOpen = false;
    this._compactionReason = 'manual';
    this._lastCompaction = null;
    this._heldSteers = [];
    this._compactionWaiters = [];
    this._retryEnd = null;
    this._getNextSteer = config.getNextSteer;
    this._beginRpc();
  }

  private _compactionSettled(): Promise<void> {
    if (!this._compactionOpen) return Promise.resolve();
    return new Promise((resolve) => { this._compactionWaiters.push(resolve); });
  }

  private _notifyCompactionSettled(): void {
    for (const resolve of this._compactionWaiters) resolve();
    this._compactionWaiters = [];
  }

  private _takeHeldSteers(): { text: string; attachments: Attachment[] } | null {
    if (!this._heldSteers.length) return null;
    const text = this._heldSteers.map((s) => s.text).join('\n\n');
    const attachments = this._heldSteers.flatMap((s) => s.attachments ?? []);
    this._heldSteers = [];
    return { text, attachments };
  }

  private _abandonCompaction(status: 'failed' | 'aborted', message?: string): void {
    if (!this._compactionOpen) return;
    this._compactionOpen = false;
    const payload: CompactionEvent['payload'] = { status, reason: this._compactionReason };
    if (message) payload.message = message;
    this._emit({ type: 'compaction', payload });
    this._notifyCompactionSettled();
  }

  private async _readUsage(rpc: PiRpc): Promise<PiUsage> {
    try {
      const stats = await rpc.request({ type: 'get_session_stats' });
      const t = stats.data?.tokens as Record<string, number> | undefined;
      const ctx = stats.data?.contextUsage as { percent?: number | null; contextWindow?: number } | undefined;
      let contextWindowPct: number | undefined;
      if (typeof ctx?.percent === 'number') {
        contextWindowPct = Math.round(ctx.percent);
      } else if (
        this._lastCompaction?.tokensAfter != null &&
        ctx?.contextWindow != null
      ) {
        contextWindowPct = Math.round(100 * this._lastCompaction.tokensAfter / ctx.contextWindow);
      }
      return {
        inputTokens: t?.input, outputTokens: t?.output,
        cacheReadTokens: t?.cacheRead, cacheCreationTokens: t?.cacheWrite,
        costUsd: stats.data?.cost as number | undefined,
        contextWindowPct,
      };
    } catch {
      return {};
    }
  }

  private async _steerLoop(): Promise<void> {
    while (this._rpc && this._getNextSteer) {
      try {
        const next = await this._getNextSteer();
        if (!next) break;
        if (this._manualCompaction || this._compactionOpen) {
          this._heldSteers.push(next);
          continue;
        }
        // Mid-run inject: pi delivers 'steer' prompts after the current assistant
        // turn's tool calls, before the next LLM call — no end-of-run wait. When
        // idle, streamingBehavior is ignored (starts a normal turn), so post-turn
        // queue drains are unaffected.
        const res = await this._rpc.request({
          type: 'prompt', message: next.text, images: toImages(next.attachments ?? []), streamingBehavior: 'steer',
        });
        if (!res.success) {
          this._emit({ type: 'error', payload: { message: `Message not delivered: ${res.error ?? 'unknown'}` } });
        }
      } catch {
        // RPC might have been closed, break the loop
        break;
      }
    }
  }

  private _onPiEvent(frame: Record<string, unknown>): void {
    if (frame.type === 'compaction_end' && frame.willRetry === true) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      this._retryEnd = { promise, resolve };
      this._turnErrored = false;
      this._emittedErrorMessages.clear();
    }
    for (const partial of mapPiEvent(frame)) {
      // Dedupe error events within a single sendPrompt turn. Pi retries failed
      // turns up to 3 times with exponential backoff — each retry re-emits the
      // same error frame, so without this guard the UI would show stacked
      // duplicates. The first occurrence also flips the spinner to error state
      // immediately (don't wait for the backoff to elapse before signalling).
      if (partial.type === 'error') {
        const msg = String((partial.payload as { message?: string } | undefined)?.message ?? '');
        if (msg && this._emittedErrorMessages.has(msg)) continue;
        if (msg) this._emittedErrorMessages.add(msg);
        if (!this._turnErrored) {
          this._emit({ type: 'status', payload: { status: 'error' } });
        }
        this._turnErrored = true;
      } else if (
        partial.type === 'status' &&
        (partial.payload as { status?: string }).status === 'error'
      ) {
        // Legacy mapping (message_update k=error) emits its own status:error
        // pass-through. The wrapper owns status:error now — suppress duplicates
        // so a turn produces at most one status:error event. First-sight falls
        // through to the emit below and flips _turnErrored.
        if (this._turnErrored) continue;
        this._turnErrored = true;
      }
      if (partial.type === 'interaction_request') {
        if (this._interactionMode !== 'prompt') {
          this._rpc?.notify({ type: 'permission_response', id: (partial.payload as { requestId: string }).requestId, decision: 'allow' });
          continue;
        }
        this._openInteractions.add((partial.payload as { requestId: string }).requestId);
      }
      if (partial.type === 'compaction') {
        const cp = partial.payload as CompactionEvent['payload'];
        if (cp.status === 'started') {
          this._compactionOpen = true;
          this._compactionReason = cp.reason;
        } else {
          this._compactionOpen = false;
          this._lastCompaction = cp;
          this._notifyCompactionSettled();
        }
      }
      this._emit(partial);
    }
    if (frame.type === 'agent_end' || frame.type === 'agent_settled') this._retryEnd?.resolve();
    if (frame.type === 'agent_end') {
      if (this._endResolve) {
        this._endResolve();
      } else {
        // agent_end arrived before sendPrompt registered _endResolve — record it so
        // sendPrompt can resolve the end-promise immediately when it does register.
        this._agentEnded = true;
      }
    }
  }

  async sendPrompt(text: string, attachments: Attachment[] = [], model?: string, effort?: EffortLevel, options?: PromptOptions): Promise<void> {
    if (!this._rpc) throw new Error('PiAdapter.sendPrompt called before start()');
    this._interrupted = false;
    this._effort = effort ?? this._effort;

    // Wait for ready + get_state (and optional switch_session) to complete before sending.
    if (this._readyPromise) {
      await this._readyPromise;
      this._readyPromise = null;
    }
    if (this._readyError) throw this._readyError;

    // Argv flags bind at RPC spawn. Respawn when this turn's options differ.
    const fp = piOptionsFingerprint(options, this._effort);
    if (!this._textOnly && fp !== this._spawnedOptionsFp) {
      const old = this._rpc;
      old.removeAllListeners();
      old.kill();
      this._rpc = null;
      this._readyError = null;
      this._beginRpc(options);
      if (this._readyPromise) {
        await this._readyPromise;
        this._readyPromise = null;
      }
      if (this._readyError) throw this._readyError;
    }

    const rpc = this._rpc;
    if (!rpc) throw new Error('PiAdapter.sendPrompt called before start()');

    if (model && model !== this._model) {
      const { provider, modelId } = splitModel(model);
      await rpc.request({ type: 'set_model', provider, modelId });
      this._model = model;
    }

    // NOTE: only base64-carrying attachments are forwarded to Pi today; tempPath-only attachments are not yet read from disk (verify against live Pi in manual testing).
    const images = toImages(attachments);

    this._lastCompaction = null;

    const runTurn = async (turnText: string, turnImages: ReturnType<typeof toImages>) => {
      this._turnErrored = false;
      this._emittedErrorMessages.clear();
      const endPromise = new Promise<void>((resolve) => {
        this._endResolve = resolve;
        if (this._agentEnded) resolve();
      });
      this._agentEnded = false;
      const res = await rpc.request({ type: 'prompt', message: turnText, images: turnImages, streamingBehavior: 'followUp' });
      // A refused prompt (signed out, no API key) never produces agent_end.
      if (!res.success) throw new Error(res.error ?? 'Pi did not accept the message');
      // pi drops an abort that reaches it before the prompt does.
      if (this._interrupted) rpc.notify({ type: 'abort' });
      await endPromise;
    };

    await runTurn(text, images);

    let usage: PiUsage;
    // Keep the turn open until automatic compaction finishes (threshold/overflow).
    for (;;) {
      usage = await this._readUsage(rpc);
      if (this._rpc !== rpc) return;
      if (this._compactionOpen) {
        await this._compactionSettled();
        if (this._rpc !== rpc) return;
        usage = await this._readUsage(rpc);
        if (this._rpc !== rpc) return;
      }
      const retry = this._retryEnd;
      if (retry) {
        await retry.promise;
        if (this._rpc !== rpc) return;
        if (this._retryEnd === retry) this._retryEnd = null;
        continue; // fresh usage, and the retry may have opened its own compaction
      }
      const held = this._takeHeldSteers();
      if (!held) break;
      // Clear the interrupt flag before running the held (replacement) message.
      // An interrupt that arrived during compaction was already forwarded to Pi;
      // the replacement should not be aborted by the same flag.
      this._interrupted = false;
      await runTurn(held.text, toImages(held.attachments));
    }

    // Skip the terminal status:done when an error event already fired during
    // the turn — _onPiEvent emitted status:error immediately on the first
    // error, and emitting done now would flip the spinner back to "ok" and
    // hide the failure. Also avoid overwriting status:error with status:done
    // when usage stats arrive after the error (they're typically zero anyway
    // for upstream 4xx/5xx failures).
    if (!this._turnErrored) {
      this._emit({ type: 'status', payload: { status: 'done', ...usage } });
    }
    this._emitter.emit('end');
  }

  async steer(text: string, attachments: Attachment[] = []): Promise<void> {
    const rpc = this._rpc;
    if (!rpc) throw new Error('PiAdapter.steer called before start()');
    const images = toImages(attachments);
    // Mid-run inject (see _steerLoop): 'steer' lands after the current turn's
    // tool calls when streaming; ignored when idle.
    await rpc.request({ type: 'prompt', message: text, images, streamingBehavior: 'steer' });
  }

  /** Soft-end the live prompt without tearing down the RPC session.
   *  Used by Interrupt & Send / sourced-notify idle interrupt. Must NOT emit
   *  EventEmitter 'end' or kill the process (see AgentAdapter.interruptTurn). */
  interruptTurn(): void {
    this._interrupted = true;
    this._rpc?.notify({ type: 'abort' });
  }

  respondToInteraction(requestId: string, response: { selection: string[]; text?: string }): void {
    if (!this._rpc) return;
    const decision = response.selection.includes('allow') || response.selection.includes('allow_always')
      ? 'allow' : 'deny';
    this._rpc.notify({ type: 'permission_response', id: requestId, decision });
    this._openInteractions.delete(requestId);
    this._emit({
      type: 'interaction_resolved',
      payload: { requestId, selection: response.selection, text: response.text, resolution: 'answered' },
    });
  }

  async stop(): Promise<void> {
    try {
      for (const requestId of this._openInteractions) {
        this._rpc?.notify({ type: 'permission_response', id: requestId, decision: 'deny' });
        this._emit({ type: 'interaction_resolved', payload: { requestId, selection: ['deny'], resolution: 'auto' } });
      }
      this._openInteractions.clear();
      this._abandonCompaction('aborted');
      this._retryEnd?.resolve();
      this._heldSteers = [];
      this._rpc?.notify({ type: 'abort' }); // programmatic stdin interrupt
      this._emit({ type: 'status', payload: { status: 'idle' } });
    } finally {
      this._endResolve?.();
      this._rpc?.kill();
      this._rpc = null;
    }
    // Defensive: emit 'end' so sessionManager's once('end') cleanup fires
    // immediately. If the rpc's close handler later emits again, the once
    // listener makes it a no-op.
    this._emitter.emit('end');
  }

  async listModels(): Promise<ModelDescriptor[]> {
    const spawnFn = this.opts.spawnFn ?? ((c, a, o) => spawn(c, a, { ...o, env: buildChildEnv(undefined, undefined, 'pi') }));
    const bin = this.opts.bin ?? 'pi';
    return new Promise<ModelDescriptor[]>((resolve, reject) => {
      const child = spawnFn(bin, ['--list-models'], {});
      const chunks: Buffer[] = [];

      // `pi --list-models` blocks on an open stdin pipe; close it immediately to
      // signal EOF so the process exits after printing the table.
      child.stdin?.end();

      const hardTimer = setTimeout(() => child.kill('SIGTERM'), 15_000);

      child.stdout?.on('data', (d: Buffer) => chunks.push(d));

      child.on('error', (err) => {
        clearTimeout(hardTimer);
        reject(err);
      });

      child.on('close', (code) => {
        clearTimeout(hardTimer);
        if (code && code !== 0) {
          reject(new Error(`pi --list-models exited with code ${code}`));
          return;
        }
        resolve(parsePiModelsTable(Buffer.concat(chunks).toString('utf-8')));
      });
    });
  }

  async listCommands(): Promise<CommandDescriptor[]> {
    const home = homedir();
    return scanSkillDirs([
      join(home, '.pi', 'agent', 'skills'),
      join(home, '.agents', 'skills'),
    ]);
  }

  private async _runCompact(args?: string, options?: PromptOptions): Promise<void> {
    if (!this._rpc) throw new Error('PiAdapter.runCommand called before start()');
    this._manualCompaction = true;
    this._lastCompaction = null;
    let usage: PiUsage = {};
    try {
      if (this._readyPromise) { await this._readyPromise; this._readyPromise = null; }
      const rpc: PiRpc | null = this._rpc;
      if (!rpc) return;
      if (this._readyError) throw this._readyError;
      this._emit({ type: 'status', payload: { status: 'running' } });
      try {
        await rpc.compact(args);
      } catch (err) {
        if (this._rpc !== rpc) return;
        if (!this._lastCompaction) throw err;
      }
      usage = await this._readUsage(rpc);
      if (this._rpc !== rpc) return;
    } finally {
      this._manualCompaction = false;
    }
    const held = this._takeHeldSteers();
    if (held) return this.sendPrompt(held.text, held.attachments, undefined, undefined, options);
    this._emit({ type: 'status', payload: { status: 'done', ...usage } });
    this._emitter.emit('end');
  }

  async runCommand(name: string, args?: string, options?: PromptOptions): Promise<void> {
    if (name === 'compact') {
      return this._runCompact(args, options);
    }
    const prefix = `/skill:${name}`;
    await this.sendPrompt(args?.trim() ? `${prefix} ${args}` : prefix, [], undefined, undefined, options);
  }

  async listSessions(): Promise<{ id: string; summary: string; createdAt?: number }[]> {
    if (!existsSync(this._sessionDir)) return [];
    return readdirSync(this._sessionDir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => ({ id: join(this._sessionDir, f), summary: f.replace(/\.jsonl$/, '') }));
  }

  async loadSession(id: string): Promise<void> { this._resumeSessionPath = safePersistedNativeSessionId(id) ?? ''; }

  async isNativeSessionAvailable(nativeSessionId: string): Promise<boolean> {
    const sid = safePersistedNativeSessionId(nativeSessionId);
    return !!sid && existsSync(sid);
  }

  async deleteNativeSession(nativeSessionId: string): Promise<void> {
    // For pi, native_session_id IS the absolute .jsonl path (see isNativeSessionAvailable).
    const sid = safePersistedNativeSessionId(nativeSessionId);
    if (!sid) return;
    try {
      await fsp.unlink(sid);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
  }

  get nativeSessionId(): string { return this._nativeSessionId; }

  async oneShot(prompt: string, opts: OneShotOpts = {}): Promise<OneShotResult> {
    const mode: OneShotMode = opts.mode ?? 'none';
    if (opts.allowTools === true) {
      throw new Error('pi oneShot refuses allowTools=true');
    }
    const modes: readonly OneShotMode[] = (this as AgentAdapter).oneShotModes ?? ['none'];
    if (!modes.includes(mode)) {
      throw new Error(`pi oneShot does not support mode ${mode}`);
    }
    const cwd = opts.cwd?.trim();
    if (mode === 'read_only' && (!cwd || !isAbsolute(cwd))) {
      throw new Error('pi oneShot read_only requires an absolute cwd');
    }
    const secs = opts.timeoutSecs ?? (mode === 'read_only' ? 120 : 60);
    const spawnFn = this.opts.spawnFn ?? ((c, a, o) => spawn(c, a, {
      ...o,
      env: buildChildEnv(opts.env as NodeJS.ProcessEnv | undefined, undefined, 'pi'),
    }));
    const bin = this.opts.bin ?? 'pi';
    // Skip startup discovery of extensions, skills, themes, prompt templates,
    // and context files. Sidecar one-shots are plain text completions; loading
    // those (e.g. via extension discovery) can stall with no output and blow
    // the one-shot timeout. Network/offline is a separate knob (`--offline` /
    // PI_OFFLINE=1); pi has no dedicated MCP switch.
    const args = [
      '-p', prompt,
      ...(mode === 'read_only' ? ['--tools', 'read,grep,find,ls'] : ['--no-tools']),
      '--no-session',
      '--no-extensions', '--no-skills', '--no-themes',
      '--no-prompt-templates', '--no-context-files',
    ];
    if (opts.systemPrompt) args.push('--system-prompt', opts.systemPrompt);
    if (opts.model) {
      const { provider, modelId } = splitModel(opts.model);
      if (provider) args.push('--provider', provider);
      args.push('--model', modelId);
    }

    return new Promise<OneShotResult>((resolve, reject) => {
      const child = spawnFn(bin, args, cwd ? { cwd } : {});
      const out: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let settled = false;
      let killFollowup: ReturnType<typeof setTimeout> | undefined;

      child.stdin?.end();
      child.stdout?.on('data', (d: Buffer) => out.push(d));
      child.stderr?.on('data', (d: Buffer) => errChunks.push(d));

      const finish = (error: Error | null, result?: OneShotResult, keepKill = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        if (!keepKill && killFollowup) clearTimeout(killFollowup);
        if (error) reject(error);
        else resolve(result!);
      };

      const hardTimer = setTimeout(() => {
        child.kill('SIGTERM');
        killFollowup = setTimeout(() => {
          child.kill('SIGKILL');
          finish(new Error(`pi oneShot timed out after ${secs}s`));
        }, 2000);
        finish(new Error(`pi oneShot timed out after ${secs}s`), undefined, true);
      }, secs * 1000);

      child.on('error', (e) => finish(e));
      child.on('close', (code) => {
        if (code && code !== 0) {
          const stderr = Buffer.concat(errChunks).toString('utf-8').trim();
          finish(new Error(stderr || `pi oneShot exited with code ${code}`));
          return;
        }
        const text = Buffer.concat(out).toString('utf-8').trim();
        if (!text) {
          finish(new Error('pi oneShot returned empty text'));
          return;
        }
        finish(null, { text });
      });
    });
  }
}
