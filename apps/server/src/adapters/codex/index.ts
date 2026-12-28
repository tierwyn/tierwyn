/**
 * CodexAdapter — drives OpenAI Codex CLI via `codex app-server` JSON-RPC 2.0 over stdio.
 *
 * Architecture:
 *  - One `codex app-server` subprocess per Tierwyn session (long-lived).
 *  - One `thread` per conversation (created with thread/start; resumed with thread/resume).
 *  - Each user prompt = one `turn/start` RPC.
 *  - Steering mid-turn: `turn/steer` with expectedTurnId.
 *  - Between turns: steer loop polls getNextSteer(); a new turn/start on non-null.
 *  - Approvals: server→client requests when interactionMode !== 'bypass'. Cards and
 *    per-method reply shapes live in approvals.ts; unknown methods get a JSON-RPC
 *    error (fail closed), never an implicit accept.
 *  - item/tool/requestUserInput (the AskUserQuestion analogue) is a question card
 *    in EVERY mode; answers go back as ToolRequestUserInputResponse keyed by id.
 *  - Skills: `skills/list` after initialize (re-run on `skills/changed`) publishes the
 *    enabled skills on the emitter's 'commands' channel; runCommand invokes one with
 *    the official `$name` text + `{type:'skill', path}` input items.
 *
 * CRITICAL — `'end'` semantics (§5 of the plan):
 *   `turn/completed` is turn-done, NOT session-done.
 *   Emit EventEmitter `'end'` ONLY when the subprocess exits.
 *   NEVER emit `'end'` on `turn/completed`.
 */

import { EventEmitter } from 'events';
import { existsSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { spawn, type SpawnOptions } from 'child_process';
import type { SpawnLike } from '../../sandbox/bwrap.js';
import { buildChildEnv } from '../../childEnv.js';
import { safeNativeSessionId } from '../sessionId.js';
import { toCodexArgs } from '../../mcp/inject.js';
import { randomUUID } from 'crypto';
import type { ChildProcess } from 'child_process';
import type { AgentAdapter, SessionConfig, Attachment, NormalisedEvent, ModelDescriptor, CommandDescriptor, EffortLevel, PromptOptions, InteractionMode, McpLiveStatus } from '@tierwyn/shared';
import { clampEffort } from '@tierwyn/shared';
import { readProfiles } from '../../profiles.js';
import { scanSkillDirs, scanProjectSkillDirs } from '../skillScan.js';
import { readCodexModelsCache } from './modelsCache.js';
import { CodexRpc } from './protocol.js';
import type { RequestId, Thread, ThreadListResult, TurnStartResult, ReviewStartResult, SkillsListParams, SkillsListResponse, UserInput, ListMcpServerStatusParams, ListMcpServerStatusResponse, McpServerConnectionStatus } from './protocol.js';
import {
  buildApprovalCard,
  approvalResponse,
  isUnsupportedElicitation,
  unsupportedElicitationMessage,
  buildUserInputRequest,
  userInputResponse,
  hasSecretQuestion,
  QUESTIONS_MODE_AUTO_ACCEPT,
} from './approvals.js';
import type { ApprovalMethod, ToolRequestUserInputParams, UserInputAnswer } from './approvals.js';
import { parseCodexRateLimitsNotification } from './probeUsage.js';
import type { ProbedRateLimits } from './probeUsage.js';
import {
  mapThreadStatusChanged,
  mapTurnStarted,
  mapAgentMessageDelta,
  mapItemStarted,
  mapItemCompleted,
  mapTokenUsageUpdated,
  mapTurnCompleted,
  contextOccupancy,
  mapError,
} from './mapping.js';
import type { MappingState, EventPayload } from './mapping.js';

export function resolveCodexSandbox(options?: PromptOptions | null): string {
  const raw = options?.['sandbox'];
  if (raw === 'read-only' || raw === 'danger-full-access' || raw === 'workspace-write') return raw;
  return 'workspace-write';
}

const CODEX_SUPER_LOCKDOWN_ARGS: readonly string[] = [
  '-c', 'web_search="disabled"',
  '-c', 'features.apps=false',
  '-c', 'features.plugins=false',
  '-c', 'features.remote_plugin=false',
  '-c', 'features.browser_use=false',
  '-c', 'features.in_app_browser=false',
  '-c', 'features.computer_use=false',
  '-c', 'features.image_generation=false',
  '-c', 'features.hooks=false',
  '-c', 'analytics.enabled=false',
];

export class CodexAdapter implements AgentAdapter {
  // ── Config ────────────────────────────────────────────────────────────────
  private readonly _bin = 'codex';
  private readonly _codexHome: string;
  private readonly _homeDir: string;
  private _interactionMode: InteractionMode;
  readonly _spawn: SpawnLike;
  private _sandboxed = false;

  // ── Wire ──────────────────────────────────────────────────────────────────
  private _proc: ChildProcess | null = null;
  private _rpc: CodexRpc | null = null;
  private _emitter = new EventEmitter();

  // ── Session ───────────────────────────────────────────────────────────────
  private _sessionId = '';
  private _threadId = '';          // native thread id, set after thread/start or thread/resume
  private _resumeThreadId = '';    // set by loadSession()
  private _threadStarted = false;  // true after the first thread/start or thread/resume
  private _threadSandbox = 'workspace-write'; // sandbox the live thread was started with
  private _model = '';
  /** Session-default effort. turn/start.effort (0.171) is per-turn and sticky;
   *  sendPrompt re-binds it on every turn/start it issues and stores the
   *  effective level here, so the steer loop's turn/start calls inherit it (they
   *  must not re-send it). The spawn `-c model_reasoning_effort=` stays as the
   *  default for review/start, which has no effort field. */
  private _effort: EffortLevel | undefined = undefined;
  private _cwd = '';
  private _seq = 0;
  private _getNextSteer?: SessionConfig['getNextSteer'];
  private _steerLoopRunning = false;
  private _endEmitted = false;     // guard: emit 'end' exactly once

  // ── Per-turn ──────────────────────────────────────────────────────────────
  private _activeTurnId: string | null = null;
  private _mappingState: MappingState = {};

  // ── Skills ────────────────────────────────────────────────────────────────
  /** Command list from the live `skills/list`; null until it answers (or forever,
 *  on an app-server without it) — then listCommands() falls back to a disk scan. */
  private _liveSkills: CommandDescriptor[] | null = null;
  /** skill name → path codex reported in skills/list (enabled skills only). A known
 *  path is what lets runCommand send the official `{type:'skill'}` item. */
  private _skillPaths = new Map<string, string>();

  // ── MCP ────────────────────────────────────────────────────────────────────
  /** Registry server ids injected at start() (`-c mcp_servers.<id>.*`; toCodexArgs
 *  keys by ResolvedMcpServer.id). mcpStatus() tags those rows `tierwyn`; anything
 *  else codex lists comes from its own config.toml / plugins (`native`). Empty on
 *  text-only sessions, which inject nothing. */
  private _injectedMcp: ReadonlySet<string> = new Set();
  private _superLockdown = false;

  // ── Account rate limits (pushed via account/rateLimits/updated) ────────────
  private _lastRateLimits?: ProbedRateLimits;

  // ── Approvals (interaction_request round-trip) ─────────────────────────────
  // Maps Tierwyn requestId → the server's JSON-RPC id plus the method and
  // params, so every reply (operator answer or stop() drain) is sent in that
  // method's own wire shape.
  private _pendingApprovals = new Map<string, ParkedApproval>();

  constructor(opts: {
    interactionMode?: 'bypass' | 'questions' | 'prompt';
    codexHome?: string;
    homeDir?: string;
    spawn?: SpawnLike;
    sandboxed?: boolean;
  } = {}) {
    this._interactionMode = opts.interactionMode ?? 'bypass';
    // ponytail: codexHome / homeDir opts exist only for test isolation; production
    // always uses ~/.codex and ~ (whose .agents/skills codex also reads).
    this._codexHome = opts.codexHome ?? join(homedir(), '.codex');
    this._homeDir = opts.homeDir ?? homedir();
    this._spawn = opts.spawn ?? spawn;
    this._sandboxed = opts.sandboxed === true;
  }

  private _effectiveSandbox(options?: PromptOptions): string {
    if (this._sandboxed) return 'danger-full-access';
    return resolveCodexSandbox(options);
  }

  streamEvents(): EventEmitter {
    return this._emitter;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  /** Build `-c model_reasoning_effort=<level>` args when effort is set and
   *  supported. turn/start.effort (0.171) is per-turn and sticky; this spawn
   *  default is what review/start (no effort field) runs with. */
  private _effortCliArgs(): string[] {
    const clamped = clampEffort('codex', this._effort);
    return clamped ? ['-c', `model_reasoning_effort=${clamped}`] : [];
  }

  async start(config: SessionConfig): Promise<void> {
    this._sessionId = config.sessionId;
    this._model = config.model;
    this._effort = config.effort;
    this._cwd = config.cwd ?? process.cwd();
    this._resumeThreadId = safeNativeSessionId(config.nativeSessionId) ?? '';
    this._threadId = '';
    this._threadStarted = false;
    this._threadSandbox = 'workspace-write';
    this._seq = 0;
    this._activeTurnId = null;
    this._mappingState = {};
    this._steerLoopRunning = false;
    this._endEmitted = false;
    this._lastRateLimits = undefined;
    this._liveSkills = null;
    this._skillPaths.clear();
    this._getNextSteer = config.getNextSteer;

    // turn/start.effort (0.171) is per-turn and sticky (sendPrompt binds it on
    // each turn it starts); the spawn `-c` below stays as the review/start default.
    const effortArgs = this._effortCliArgs();
    // Registry MCP via `-c mcp_servers.<id>.*` (V4). Secrets never on argv: stdio
    // secret env is forwarded by name (env_vars), secret headers via env_http_headers.
    const servers = config.textOnly ? [] : (config.mcpServers ?? []);
    const mcp = config.textOnly ? { args: [], env: {} } : toCodexArgs(servers);
    this._injectedMcp = new Set(servers.map((s) => s.id));
    this._superLockdown = config.superLockdown === true;
    // workspace-write blocks all sockets by default — including loopback, so the
    // agent couldn't reach Tierwyn's own API (/spawn, /agent/plugins, …). Keep the
    // file-write jail, allow network. No effect in read-only / danger-full-access.
    const netArgs = ['-c', 'sandbox_workspace_write.network_access=true'];
    // providerWebOff is not the Super lockdown: no hook/plugin changes, no native-MCP check.
    const lockdownArgs = this._superLockdown
      ? [...CODEX_SUPER_LOCKDOWN_ARGS]
      : config.providerWebOff ? ['-c', 'web_search="disabled"'] : [];
    const proc = this._spawn(this._bin, ['app-server', ...netArgs, ...lockdownArgs, ...effortArgs, ...mcp.args], {
      cwd: this._cwd || undefined,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildChildEnv(mcp.env, undefined, 'codex'),
    } as SpawnOptions);
    this._proc = proc;

    if (!proc.stdin || !proc.stdout) {
      this._emitE({ type: 'error', payload: { message: 'codex app-server subprocess has no stdio' } });
      this._emitE({ type: 'status', payload: { status: 'error' } });
      return;
    }

    const rpc = new CodexRpc(proc.stdin, proc.stdout);
    this._rpc = rpc;

    // Wire approval server-request handler
    rpc.onServerRequest((method, id, params) => {
      this._handleApprovalRequest(method, id, params);
    });

    // Wire all notification handlers
    rpc.on('thread/status/changed', (p) => {
      const ev = mapThreadStatusChanged(p as Parameters<typeof mapThreadStatusChanged>[0]);
      if (ev) this._emitE(ev);
    });

    rpc.on('turn/started', (p) => {
      const params = p as { threadId: string; turn: { id: string } };
      // Capture the turn id from the notification (belt-and-suspenders alongside turn/start result)
      if (!this._activeTurnId && params.turn?.id) {
        this._activeTurnId = params.turn.id;
      }
      this._emitE(mapTurnStarted(params as Parameters<typeof mapTurnStarted>[0]));
    });

    rpc.on('item/agentMessage/delta', (p) => {
      this._emitE(mapAgentMessageDelta(p as Parameters<typeof mapAgentMessageDelta>[0]));
    });

    rpc.on('item/started', (p) => {
      const ev = mapItemStarted(p as Parameters<typeof mapItemStarted>[0], this._mappingState);
      if (ev) this._emitE(ev);
    });

    rpc.on('item/completed', (p) => {
      const evs = mapItemCompleted(p as Parameters<typeof mapItemCompleted>[0], this._mappingState);
      for (const ev of evs) this._emitE(ev);
    });

    rpc.on('thread/tokenUsage/updated', (p) => {
      mapTokenUsageUpdated(
        p as Parameters<typeof mapTokenUsageUpdated>[0],
        this._mappingState,
      );
    });

    // Account rate limits pushed mid-session — fresher than any probe and free.
    // Params may be the rateLimits object directly; the dual-shape parser handles
    // both that and a {rateLimits} wrapper.
    rpc.on('account/rateLimits/updated', (p) => {
      this._lastRateLimits = parseCodexRateLimitsNotification(p);
    });

    rpc.on('turn/completed', (p) => {
      this._activeTurnId = null;
      const ev = mapTurnCompleted(p as Parameters<typeof mapTurnCompleted>[0], this._mappingState);
      this._emitE(ev);
      // DO NOT emit 'end' here — subprocess stays alive for the steer loop.
      // Start the steer polling loop so the next prompt can be delivered.
      void this._runSteerLoop().catch(() => { /* swallow */ });
    });

    rpc.on('error', (p) => {
      const evs = mapError(p as Parameters<typeof mapError>[0]);
      for (const ev of evs) this._emitE(ev);
      // No steer-resolver drain here: the steer loop (started in sendPrompt)
      // already holds the parked resolver, and an extra getNextSteer() call
      // would park a SECOND resolver that silently eats the next steer.
      // Cleanup on 'end' resolves parked resolvers with null.
    });

    // Stderr: forward to message events for visibility (debug only — most errors come via notifications)
    if (proc.stderr) {
      const { createInterface } = await import('readline');
      const rlErr = createInterface({ input: proc.stderr });
      rlErr.on('line', (line) => {
        const trimmed = line.trim();
        if (trimmed) {
          // Only log; don't flood the UI
          console.error(`[codex-stderr] ${trimmed}`);
        }
      });
    }

    // On subprocess close/error → emit 'end' (the one true signal)
    proc.on('error', (err) => {
      this._rpc?.drainPending(err.message);
      this._expirePendingApprovals();
      this._emitE({ type: 'error', payload: { message: `codex subprocess error: ${err.message}` } });
      this._emitE({ type: 'status', payload: { status: 'error' } });
      this._emitEnd();
    });

    proc.on('close', (code) => {
      if (code !== 0 && code !== null) {
        this._emitE({ type: 'error', payload: { message: `codex exited with code ${code}` } });
        this._emitE({ type: 'status', payload: { status: 'error' } });
      }
      this._rpc?.drainPending('subprocess closed');
      this._expirePendingApprovals();
      this._emitEnd();
    });

    // Watched skill files changed on disk: an invalidation signal — re-run
    // skills/list past codex's cache.
    rpc.on('skills/changed', () => {
      void this._refreshLiveSkills(true);
    });

    // Initialize handshake (§2.2)
    await rpc.initialize();

    // Live skill list: best-effort and deliberately not awaited. Until it answers
    // (or forever, on an older app-server) listCommands() uses the disk scan.
    void this._refreshLiveSkills();
  }

  async sendPrompt(text: string, attachments: Attachment[] = [], model?: string, effort?: EffortLevel, options?: PromptOptions): Promise<void> {
    if (!this._rpc) {
      this._emitE({ type: 'error', payload: { message: 'CodexAdapter.sendPrompt called before start()' } });
      this._emitE({ type: 'status', payload: { status: 'error' } });
      return;
    }

    this._emitE({ type: 'status', payload: { status: 'running' } });

    const activeModel = model ?? this._model;
    const sandbox = this._effectiveSandbox(options);
    this._resetThreadIfSandboxChanged(sandbox);

    if (!(await this._ensureThread(activeModel, sandbox))) return;

    // Build user input array (§2.8 — vision support)
    const input = buildUserInput(text, attachments);

    // Per-turn effort (turn/start.effort, stable since 0.171): an explicit level
    // wins, else the session default from start(). Clamped to codex's levels.
    // Sticky on the codex side ("for this turn and subsequent turns"), so the
    // steer loop's turn/start calls inherit it and must not re-send it.
    const eff = clampEffort('codex', effort ?? this._effort);
    this._effort = eff ?? this._effort;

    // Start the turn
    const turnResult = await this._rpc.send('turn/start', {
      threadId: this._threadId,
      input,
      ...(eff ? { effort: eff } : {}),
    }) as TurnStartResult;

    this._activeTurnId = turnResult.turn.id;

    // Immediate steering: park on getNextSteer from turn one so a mid-turn
    // operator steer is injected via turn/steer right away, instead of
    // queueing until the first turn/completed. Guarded no-op on re-entry.
    void this._runSteerLoop().catch(() => { /* swallow */ });
  }

  async steer(text: string, attachments: Attachment[] = []): Promise<void> {
    // Present so `typeof adapter.steer === 'function'` gates `injectable` in SessionManager.
    // If a turn is live, issue turn/steer; otherwise the steer loop handles between-turn steers.
    if (!this._rpc || !this._threadId) return;

    if (this._activeTurnId) {
      const input = buildUserInput(text, attachments);
      try {
        await this._rpc.send('turn/steer', {
          threadId: this._threadId,
          input,
          expectedTurnId: this._activeTurnId,
        });
        this._emitE({ type: 'status', payload: { status: 'running' } });
      } catch (err) {
        // expectedTurnId mismatch is the common failure — the turn may have completed.
        // Silently ignore; the steer loop will deliver it as a new turn.
        console.warn(`[codex] turn/steer failed: ${(err as Error).message}`);
      }
    }
    // Between-turn steers: handled by the steer loop awaiting getNextSteer()
  }

  respondToInteraction(
    requestId: string,
    response: { selection: string[]; text?: string; answers?: { selection: string[]; text?: string }[] },
  ): void {
    const parked = this._pendingApprovals.get(requestId);
    if (!parked) return;
    this._pendingApprovals.delete(requestId);

    const choiceId = response.selection[0];
    // Question cards answer per question (answers[i] aligns with questions[i]).
    // A client that answers a single question with top-level selection / text
    // only is wrapped as that one answer.
    const isUserInput = parked.method === USER_INPUT_METHOD;
    const answers = isUserInput
      ? (response.answers && response.answers.length > 0 ? response.answers : [response])
      : undefined;
    this._replyParked(parked, choiceId, answers);

    // An unsupported elicitation was shown as a card (the operator sees the
    // request) but cannot be answered: say so instead of failing silently.
    if (parked.method === 'mcpServer/elicitation/request' && choiceId === 'allow' && isUnsupportedElicitation(parked.params)) {
      this._emitE({ type: 'error', payload: { message: unsupportedElicitationMessage(parked.params) } });
    }

    // A secret answer must reach codex — it IS the answer — but must never be
    // echoed into an event (transcript, notifications, logs): the resolved card
    // then carries no selection and no text key at all.
    const secret = isUserInput && hasSecretQuestion(parked.params);
    this._emitE({
      type: 'interaction_resolved',
      payload: {
        requestId,
        selection: secret ? [] : response.selection,
        ...(secret ? {} : { text: response.text }),
        resolution: 'answered',
      },
    });
    this._emitE({ type: 'status', payload: { status: 'running' } });
  }

  async stop(): Promise<void> {
    // Interrupt any live turn
    if (this._rpc && this._threadId && this._activeTurnId) {
      try {
        await this._rpc.send('turn/interrupt', {
          threadId: this._threadId,
          turnId: this._activeTurnId,
        });
      } catch { /* best effort */ }
    }
    this._activeTurnId = null;

    // Drain pending approvals so codex doesn't wait on them. Each method gets
    // its own decline shape: a generic {decision:'decline'} fails deserialization
    // for permissions / elicitation requests and leaves the thread hanging.
    for (const [requestId, parked] of this._pendingApprovals) {
      this._replyParked(parked, undefined, undefined);
      this._emitE({
        type: 'interaction_resolved',
        payload: { requestId, selection: [], resolution: 'auto' },
      });
    }
    this._pendingApprovals.clear();

    // Resolve the steer loop's parked resolver with null so it exits
    // (getNextSteer() will return null on the next call — SessionManager drains it)
    // We do this by killing the proc, which triggers the 'close' event which emits 'end',
    // which SessionManager intercepts — then it resolves any parked steers with null.

    this._emitE({ type: 'status', payload: { status: 'idle' } });

    try {
      this._proc?.kill('SIGTERM');
    } finally {
      this._proc = null;
      this._rpc = null;
    }
    // 'end' will fire from the 'close' handler on the process (or we emit it here defensively)
    this._emitEnd();
  }

  async setPermissionMode(mode: InteractionMode): Promise<void> {
    this._interactionMode = mode;   // _handleApprovalRequest reads this live for the questions auto-accept
    // approvalPolicy binds at thread/start|resume: re-bind the live thread at the
    // next turn start, preserving context via thread/resume with the same thread id.
    if (this._threadStarted && this._threadId) {
      this._threadStarted = false;
      this._resumeThreadId = this._threadId;
    }
  }

  // ── Sessions ──────────────────────────────────────────────────────────────

  async listSessions(): Promise<{ id: string; summary: string; createdAt?: number }[]> {
    if (!this._rpc) return [];
    try {
      const result = await this._rpc.send('thread/list', { limit: 50 }) as ThreadListResult;
      return (result.data ?? []).map((t: Thread) => ({
        id: t.id,
        summary: t.preview || t.id,
        createdAt: t.createdAt ? t.createdAt * 1000 : undefined,
      }));
    } catch {
      return [];
    }
  }

  async loadSession(id: string): Promise<void> {
    this._resumeThreadId = safeNativeSessionId(id) ?? '';
  }

  async isNativeSessionAvailable(id: string): Promise<boolean> {
    // Non-spawning on-disk check: codex session files land at
    // ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl
    // ponytail: recursive dir walk — shallow tree (4 levels max), acceptable
    const sessionsDir = join(this._codexHome, 'sessions');
    for (let attempt = 0; attempt < 5; attempt++) {
      if (existsSync(sessionsDir) && walkForThread(sessionsDir, id)) return true;
      if (attempt < 4) await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  }

  async listCommands(): Promise<CommandDescriptor[]> {
    // ponytail: discovery calls this on a bare (un-started) adapter, so until
    // `skills/list` has answered it is a filesystem scan (SKILL.md format, codex's
    // own skill roots, first name wins). The live list then wins: it is what
    // codex can actually invoke, plugin and system skills included.
    return commandList(this._liveSkills ?? this._scanSkills());
  }

  async runCommand(name: string, args?: string, options?: PromptOptions): Promise<void> {
    if (!this._rpc) {
      this._emitE({ type: 'error', payload: { message: 'CodexAdapter.runCommand called before start()' } });
      this._emitE({ type: 'status', payload: { status: 'error' } });
      return;
    }
    this._emitE({ type: 'status', payload: { status: 'running' } });
    const sandbox = this._effectiveSandbox(options);
    this._resetThreadIfSandboxChanged(sandbox);
    if (!(await this._ensureThread(undefined, sandbox))) return;

    if (name === 'review') {
      const target = args?.trim()
        ? { type: 'custom' as const, instructions: args.trim() }
        : { type: 'uncommittedChanges' as const };
      const result = await this._rpc.send('review/start', {
        threadId: this._threadId,
        target,
        delivery: 'inline',
      }) as ReviewStartResult;
      this._activeTurnId = result.turn.id;
      return;
    }

    if (name === 'compact') {
      // Response is {}; _activeTurnId arrives on the `turn/started` notification.
      // Mid-compact steers fail `turn/steer` (compact turns aren't steerable) and
      // fall back to `turn/start` in the steer loop automatically.
      await this._rpc.send('thread/compact/start', { threadId: this._threadId });
      void this._runSteerLoop().catch(() => { /* swallow */ });
      return;
    }

    // Skill: codex's official invoke — `$name` text plus a `{type:'skill'}` item
    // carrying the path codex reported in skills/list. Without a known path
    // (scan-only skill, skills/list not answered yet, remote host) the `$name`
    // text alone still resolves. The old "/<name>" form was plain text to codex.
    const skillPath = this._skillPaths.get(name);
    const text = `$${name}${args?.trim() ? ` ${args.trim()}` : ''}`;
    const input = buildUserInput(text, [], skillPath ? { name, path: skillPath } : undefined);
    const turnResult = await this._rpc.send('turn/start', { threadId: this._threadId, input }) as TurnStartResult;
    this._activeTurnId = turnResult.turn.id;
    void this._runSteerLoop().catch(() => { /* swallow */ });
  }

  async listModels(): Promise<ModelDescriptor[]> {
    const cached = readCodexModelsCache(this._codexHome);
    if (cached.length > 0) return cached;
    return readProfiles()
      .filter((p) => p.agentType === 'codex')
      .map((p) => ({
        name: p.model,
        label: p.label,
        provider: p.provider,
        vision: p.vision,
        steer: p.steer,
        contextWindow: p.contextWindow,
      }));
  }

  get nativeSessionId(): string {
    return this._threadId || this._resumeThreadId;
  }

  /** Last rate limits pushed via account/rateLimits/updated, if any. Read by
   *  the usage route via an (adapter as { getLiveRateLimits? }) cast — not part
   *  of the AgentAdapter interface. */
  getLiveRateLimits(): ProbedRateLimits | undefined {
    return this._lastRateLimits;
  }

  /** Mid-turn context % from the latest `thread/tokenUsage/updated` snapshot —
   *  the same occupancy mapTurnCompleted reports at turn end (contextOccupancy),
   *  readable while the turn is still running. `{}` before the first snapshot
   *  of a turn (the steer-loop reset drops per-turn state), so the last
   *  persisted turn-end snapshot stays on screen. Forwarded on remote hosts
   *  (OPTIONAL_ADAPTER_METHODS). */
  getLiveContextWindowUsage(): { contextWindowPct?: number; contextWindowSize?: number } {
    const occ = contextOccupancy(this._mappingState);
    return occ ? { contextWindowPct: occ.pct, contextWindowSize: occ.size } : {};
  }

  /** Live MCP server status for the chip: `mcpServerStatus/list` against the live
   *  thread (stable in 0.171), so codex reuses the thread's own MCP connections.
   *  Only name / status / source / toolCount leave the adapter — the raw row also
   *  carries endpoint origins and auth details. `no_live_query` before start() or
   *  before the first turn (no thread yet); the route maps it to 409 no_live_session.
   *  Forwarded on remote hosts (SESSION_CALL_METHODS). */
  async mcpStatus(): Promise<McpLiveStatus[]> {
    if (!this._rpc || !this._threadId) throw new Error('no_live_query');
    const out: McpLiveStatus[] = [];
    let cursor: string | undefined;
    // Pages are followed; the bound keeps a server that keeps handing back a
    // cursor from spinning the request.
    for (let page = 0; page < 50; page++) {
      const params: ListMcpServerStatusParams = {
        threadId: this._threadId,
        detail: 'toolsAndAuthOnly',
        ...(cursor ? { cursor } : {}),
      };
      const res = await this._rpc.send('mcpServerStatus/list', params) as ListMcpServerStatusResponse;
      for (const s of res?.data ?? []) {
        if (!s || typeof s.name !== 'string') continue;
        out.push({
          name: s.name,
          status: mcpRuntimeStatusToLive(s.runtimeStatus),
          source: this._injectedMcp.has(s.name) ? 'tierwyn' : 'native',
          toolCount: Object.keys(s.tools ?? {}).length,
        });
      }
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }
    return out;
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  /** Re-bind the live thread via thread/resume so the next _ensureThread call applies the new sandbox without losing context. */
  private _resetThreadIfSandboxChanged(sandbox: string): void {
    if (this._threadStarted && this._threadSandbox !== sandbox) {
      this._threadStarted = false;
      if (this._threadId) this._resumeThreadId = this._threadId;
    }
  }

  /** Disk fallback for listCommands(): codex's skill roots in its load order
   *  (first name wins), plus the project's `.agents/skills` up to the repo root
   *  once a session cwd is known. */
  private _scanSkills(): CommandDescriptor[] {
    const skills = scanSkillDirs([
      join(this._codexHome, 'skills'),
      join(this._codexHome, 'skills', '.system'),
      join(this._homeDir, '.agents', 'skills'),
      '/etc/codex/skills',
    ]);
    if (!this._cwd) return skills;
    return [...skills, ...scanProjectSkillDirs(this._cwd, this._homeDir, join('.agents', 'skills'))];
  }

  /** Ask codex which skills it can invoke (`skills/list`, stable in 0.171) and
   *  publish the enabled ones on the emitter's 'commands' channel — sessionManager
   *  turns that into record.liveCommands + commands_updated. Their paths are what
   *  runCommand builds the `{type:'skill'}` item from. Best-effort: on any failure
   *  (older app-server, dead subprocess) the disk scan stays the list. */
  private async _refreshLiveSkills(forceReload = false): Promise<void> {
    const rpc = this._rpc;
    if (!rpc) return;
    try {
      const params: SkillsListParams = {
        ...(this._cwd ? { cwds: [this._cwd] } : {}),
        ...(forceReload ? { forceReload: true } : {}),
      };
      const result = await rpc.send('skills/list', params) as SkillsListResponse;
      if (this._rpc !== rpc) return; // stopped or restarted while in flight
      const skills: CommandDescriptor[] = [];
      const paths = new Map<string, string>();
      const seen = new Set<string>();
      for (const entry of result?.data ?? []) {
        for (const s of entry?.skills ?? []) {
          if (!s || s.enabled !== true || typeof s.name !== 'string' || !s.name || seen.has(s.name)) continue;
          seen.add(s.name);
          skills.push({
            name: s.name,
            label: s.name,
            description: typeof s.description === 'string' ? s.description : '',
            sourceDetail: 'skill',
          });
          if (typeof s.path === 'string' && s.path) paths.set(s.name, s.path);
        }
      }
      this._liveSkills = skills;
      this._skillPaths = paths;
      this._emitter.emit('commands', commandList(skills));
    } catch {
      // Best-effort: the disk scan remains the list.
    }
  }

  private async _verifyNoNativeMcp(): Promise<boolean> {
    let servers: McpLiveStatus[];
    try {
      servers = await this.mcpStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this._emitE({ type: 'error', payload: { message: `native_mcp_unverifiable: ${msg}` } });
      this._emitE({ type: 'status', payload: { status: 'error' } });
      await this.stop();
      return false;
    }
    const nativeNames = servers.filter((s) => s.source === 'native').map((s) => s.name);
    if (nativeNames.length > 0) {
      this._emitE({ type: 'error', payload: { message: `native_mcp_present: ${nativeNames.join(', ')}` } });
      this._emitE({ type: 'status', payload: { status: 'error' } });
      await this.stop();
      return false;
    }
    return true;
  }

  /** Idempotent thread start/resume. Guards on _threadStarted so caller can call multiple times. */
  private async _ensureThread(model?: string, sandbox = 'workspace-write'): Promise<boolean> {
    if (this._threadStarted) return true;
    if (!this._rpc) return false;
    const activeModel = model ?? this._model;
    const approvalPolicy = this._interactionMode !== 'bypass' ? 'on-request' : 'never';
    let result: { thread: Thread };
    if (this._resumeThreadId) {
      result = await this._rpc.send('thread/resume', {
        threadId: this._resumeThreadId,
        model: activeModel,
        cwd: this._cwd,
        sandbox,
        approvalPolicy,
      }) as { thread: Thread };
    } else {
      result = await this._rpc.send('thread/start', {
        model: activeModel,
        cwd: this._cwd,
        sandbox,
        approvalPolicy,
      }) as { thread: Thread };
    }
    this._threadId = result.thread.id;
    this._threadSandbox = sandbox;
    if (this._superLockdown) {
      const ok = await this._verifyNoNativeMcp();
      if (!ok) return false;
    }
    this._threadStarted = true;
    return true;
  }

  /**
   * Long-running steer loop. Started in sendPrompt right after turn/start, so
   * a resolver is parked for the WHOLE session (SessionManager resolves it the
   * moment the operator steers — including mid-turn). Also re-entered from
   * turn/completed as a guarded no-op safety net.
   *
   * Delivery is routed by turn state:
   *  - Live turn → native turn/steer with expectedTurnId (immediate mid-turn
   *    injection). On failure (turn just completed → id mismatch) fall back
   *    to turn/start.
   *  - No live turn → turn/start (a fresh follow-up turn).
   *
   * Null from getNextSteer means session ended — just exit; SessionManager
   * calls stop(). _steerLoopRunning guard prevents two concurrent loops.
   */
  private async _runSteerLoop(): Promise<void> {
    if (this._steerLoopRunning) return;
    if (!this._getNextSteer) return;
    this._steerLoopRunning = true;
    try {
      while (this._proc && this._rpc) {
        const next = await this._getNextSteer();
        if (next === null) {
          // Session ended — stop() will be called by SessionManager
          return;
        }
        if (!this._proc || !this._rpc || !this._threadId) return;

        const input = buildUserInput(next.text, next.attachments ?? []);

        // Mid-turn: inject into the live turn via turn/steer.
        if (this._activeTurnId) {
          try {
            await this._rpc.send('turn/steer', {
              threadId: this._threadId,
              input,
              expectedTurnId: this._activeTurnId,
            });
            this._emitE({ type: 'status', payload: { status: 'running' } });
            continue;
          } catch (err) {
            // Common failure: the turn completed in the race window and the
            // expectedTurnId no longer matches. Deliver as a new turn instead.
            console.warn(`[codex] turn/steer failed, falling back to turn/start: ${(err as Error).message}`);
          }
        }

        // Between turns (or turn/steer fallback): start a fresh turn.
        // Per-turn state is dropped; path-A helper snapshots survive it — a
        // sub-agent can outlive the turn that spawned it and startedAt is the
        // first sighting, not the turn's.
        this._mappingState = { helpers: this._mappingState.helpers };
        this._emitE({ type: 'status', payload: { status: 'running' } });
        try {
          const turnResult = await this._rpc.send('turn/start', {
            threadId: this._threadId,
            input,
          }) as TurnStartResult;
          this._activeTurnId = turnResult.turn.id;
        } catch (err) {
          this._emitE({ type: 'error', payload: { message: `Failed to start steer turn: ${(err as Error).message}` } });
          this._emitE({ type: 'status', payload: { status: 'error' } });
          return;
        }
      }
    } finally {
      this._steerLoopRunning = false;
    }
  }

  /**
   * Server→client request. Fail closed: anything this adapter does not know
   * how to answer gets a JSON-RPC error (-32601), never an implicit accept.
   */
  private _handleApprovalRequest(method: string, rpcId: RequestId, params: unknown): void {
    // Stopped / never started: there is no wire to answer on and nothing can
    // ever resolve a card, so do not park one.
    if (!this._rpc) return;

    const p = typeof params === 'object' && params !== null && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : {};

    // item/tool/requestUserInput is the AskUserQuestion analogue, not a gate: it
    // is surfaced as a question card in EVERY mode, 'questions' included. In
    // 'bypass' the thread runs approvalPolicy 'never' so it should not arrive;
    // if it does, surface it rather than auto-answer empty for the operator.
    if (method === USER_INPUT_METHOD) {
      const card = buildUserInputRequest(p as unknown as ToolRequestUserInputParams);
      const requestId = randomUUID();
      this._pendingApprovals.set(requestId, { rpcId, method, params: p });
      this._emitE({
        type: 'interaction_request',
        payload: { requestId, kind: 'question', prompt: card.prompt, choices: card.choices, questions: card.questions },
      });
      this._emitE({ type: 'status', payload: { status: 'waiting' } });
      return;
    }

    // In 'questions' mode auto-allow the shell / file / permissions gates only,
    // each with its own reply shape. Elicitation and unknown methods fall through.
    if (this._interactionMode === 'questions' && QUESTIONS_MODE_AUTO_ACCEPT.has(method)) {
      this._rpc.respond(rpcId, approvalResponse(method as ApprovalMethod, p, 'allow'));
      return;
    }

    const card = buildApprovalCard(method, p);
    if (!card) {
      console.warn(`[codex] unsupported server request ${method}; replied with a JSON-RPC error (-32601)`);
      this._rpc.respondError(rpcId, -32601, `tierwyn: unsupported server request ${method}`);
      return;
    }

    const requestId = randomUUID();
    this._pendingApprovals.set(requestId, { rpcId, method, params: p });

    this._emitE({
      type: 'interaction_request',
      payload: { requestId, kind: 'permission', ...card },
    });
    this._emitE({ type: 'status', payload: { status: 'waiting' } });
  }

  /** Answer a parked server request in that method's own wire shape. A choice id
   *  of undefined is the stop() drain (= decline); a question card drained that
   *  way answers every question with `{answers: []}`. */
  private _replyParked(parked: ParkedApproval, choiceId: string | undefined, answers?: UserInputAnswer[]): void {
    const result = parked.method === USER_INPUT_METHOD
      ? userInputResponse(parked.params as unknown as ToolRequestUserInputParams, answers)
      : approvalResponse(parked.method as ApprovalMethod, parked.params, choiceId);
    this._rpc?.respond(parked.rpcId, result);
  }

  /** Subprocess gone: nothing parked can be answered any more. Close the cards
   *  as 'expired' and forget them, so a late click is a no-op rather than a
   *  reply into a dead pipe followed by a bogus 'running' status. */
  private _expirePendingApprovals(): void {
    for (const [requestId] of this._pendingApprovals) {
      this._emitE({
        type: 'interaction_resolved',
        payload: { requestId, selection: [], resolution: 'expired' },
      });
    }
    this._pendingApprovals.clear();
  }

  private _emitE(ev: Omit<NormalisedEvent, 'sessionId' | 'seq' | 'ts'> | EventPayload): void {
    const full: NormalisedEvent = {
      ...(ev as Omit<NormalisedEvent, 'sessionId' | 'seq' | 'ts'>),
      sessionId: this._sessionId,
      seq: ++this._seq,
      ts: Date.now(),
    } as NormalisedEvent;
    this._emitter.emit('event', full);
  }

  /** Emit EventEmitter 'end' exactly once (subprocess lifecycle signal). */
  private _emitEnd(): void {
    if (this._endEmitted) return;
    this._endEmitted = true;
    this._emitter.emit('end');
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────

/** A parked server→client request awaiting the operator (or the stop() drain). */
type ParkedApproval = { rpcId: RequestId; method: string; params: Record<string, unknown> };

const USER_INPUT_METHOD = 'item/tool/requestUserInput';

const REVIEW_COMMAND: CommandDescriptor = {
  name: 'review',
  label: 'review',
  description: 'Run a Codex code review on the current changes.',
  sourceDetail: 'builtin',
};

const COMPACT_COMMAND: CommandDescriptor = {
  name: 'compact',
  label: 'compact',
  description: 'Compact the Codex thread history (native, this thread only).',
  sourceDetail: 'builtin',
};

/** Builtins first, then skills; first name wins (skills named `review`/`compact` lose). */
function commandList(skills: CommandDescriptor[]): CommandDescriptor[] {
  const seen = new Set<string>();
  const out: CommandDescriptor[] = [];
  for (const cmd of [REVIEW_COMMAND, COMPACT_COMMAND, ...skills]) {
    if (seen.has(cmd.name)) continue;
    seen.add(cmd.name);
    out.push(cmd);
  }
  return out;
}

/** Walk dir tree (depth ≤ 5) looking for a rollout-*-<threadId>.jsonl file. */
function walkForThread(dir: string, threadId: string): boolean {
  try {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      try {
        if (statSync(full).isDirectory()) {
          if (walkForThread(full, threadId)) return true;
        } else if (entry.endsWith(`-${threadId}.jsonl`)) {
          return true;
        }
      } catch { /* skip unreadable entries */ }
    }
  } catch { /* skip unreadable dirs */ }
  return false;
}

/** v2 McpServerConnectionStatus → McpLiveStatus.status. notStarted / starting /
 *  unavailable (null) all read as `pending`; an unknown future value too. */
function mcpRuntimeStatusToLive(status: McpServerConnectionStatus | null | undefined): McpLiveStatus['status'] {
  switch (status) {
    case 'connected': return 'connected';
    case 'authenticationRequired': return 'needs-auth';
    case 'failed':
    case 'cancelled': return 'failed';
    case 'disabled': return 'disabled';
    default: return 'pending';
  }
}

/** Build the turn/start input array from text + attachments (§2.8), followed by
 *  the optional `{type:'skill'}` item that is codex's official skill invoke. */
function buildUserInput(
  text: string,
  attachments: Attachment[],
  skill?: { name: string; path: string },
): UserInput[] {
  const inputs: UserInput[] = [{ type: 'text', text, text_elements: [] }];
  for (const att of attachments) {
    if (att.tempPath) {
      inputs.push({ type: 'localImage', path: att.tempPath });
    } else if (att.base64) {
      inputs.push({ type: 'image', url: `data:${att.mediaType};base64,${att.base64}` });
    }
  }
  if (skill) inputs.push({ type: 'skill', name: skill.name, path: skill.path });
  return inputs;
}
