import { randomUUID } from 'crypto';
import { mkdirSync } from 'fs';
import { join } from 'path';
import type { AgentAdapter, AgentStatus, LlmCleanupTransport, NormalisedEvent } from '@tierwyn/shared';
import type { AdapterFactoryOpts } from '../registry.js';
import { clean } from '../adapters/whisper.js';
import {
  assembleUserMessage, capDirectHistory, FRONT_SYSTEM_PROMPT, rotationSeed, SESSION_ROTATE_AFTER,
  SESSION_ROTATE_SEED, type HistoryTurn,
} from './prompt.js';
import type { HelloBrief } from './digest.js';

export interface FrontTurnInput {
  utterance: string;
  kind: 'utterance' | 'report' | 'hello' | 'priming' | 'progress' | 'btw';
  digest: string;
  agentStatus: 'idle' | 'running' | 'waiting' | 'error' | 'none';
  /** Optional age of the current agent status, seconds. */
  agentAgeSec?: number;
  /** Operator stopped after a W/hold; the prompt must not answer W. */
  flush?: boolean;
  /** Optional call-start brief category for HELLO turns. */
  brief?: Exclude<HelloBrief, null>;
  /** Operator question for BTW turns. */
  question?: string;
  /** Current project and conversation name; omitted on priming. */
  context?: string;
  /** Retry after an untagged operator reply. */
  retag?: boolean;
  /** Server-written outcome of the operator's previous request (utterances only). */
  lastRequest?: string;
}

export interface FrontBackend {
  streamReply(input: FrontTurnInput, signal: AbortSignal): AsyncIterable<string>;
  close(): Promise<void>;
  /** Warm the held-open session (adapter.start) without a user turn. */
  prepare?(): Promise<void>;
}

export type CreateAdapter = (agentType: string, opts?: AdapterFactoryOpts) => AgentAdapter;

/** Prompt mode: this long without any reply text fails the turn. */
export const FRONT_TURN_TIMEOUT_MS = 30_000;
/** Prompt mode: how long an interrupted turn may take to stop before the session is replaced. */
export const FRONT_ABORT_DRAIN_MS = 5_000;

/**
 * Held-open textOnly agent session (backend C).
 * claude-code: turns after the first are fed via getNextSteer so the SDK query stays alive.
 * Any other agent ("prompt mode"): one sendPrompt per turn on the same process.
 */
export class SessionBackend implements FrontBackend {
  private adapter: AgentAdapter;
  private started = false;
  private queryStarted = false;
  private closed = false;
  /** SDK query ended (error/end). Next streamReply recreates the adapter. */
  private dead = false;
  private waiters: Array<(v: { text: string } | null) => void> = [];
  private queue: Array<{ text: string } | null> = [];
  private turnWait: Array<() => void> = [];
  private turnBusy = false;
  /** Prompt mode: what this call has said so far, replayed when the session is replaced. */
  private history: HistoryTurn[] = [];
  /** The priming digest: turns from before this session. */
  private seed = '';
  private replayHistory = false;

  constructor(
    private readonly opts: {
      createAdapter: CreateAdapter;
      agentType: string;
      model: string;
      cwd: string;
      turnTimeoutMs?: number;
      abortDrainMs?: number;
    },
  ) {
    this.adapter = opts.createAdapter(opts.agentType, { interactionMode: 'bypass' });
  }

  private get promptMode(): boolean {
    return this.opts.agentType !== 'claude-code';
  }

  async prepare(): Promise<void> {
    if (this.started || this.closed) return;
    mkdirSync(this.opts.cwd, { recursive: true });
    await this.adapter.start({
      sessionId: randomUUID(),
      conversationId: '',
      cwd: this.opts.cwd,
      model: this.opts.model,
      textOnly: true,
      textOnlySystemPrompt: FRONT_SYSTEM_PROMPT,
      ...(this.promptMode ? {} : { getNextSteer: () => this.pull() }),
      // Lowest setting, so a reasoning model answers quickly. Haiku and Pi keep their default.
      ...(this.opts.agentType === 'deepseek' || (this.opts.agentType === 'claude-code' && !/haiku/i.test(this.opts.model))
        ? { effort: 'low' as const } : {}),
    });
    this.started = true;
    // close() ran while this was starting, so its stop() found no process to end.
    if (this.closed) await this.adapter.stop().catch(() => { /* already gone */ });
  }

  private pull(): Promise<{ text: string } | null> {
    if (this.queue.length) return Promise.resolve(this.queue.shift()!);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private pushSteer(msg: { text: string } | null): void {
    const w = this.waiters.shift();
    if (w) w(msg);
    else this.queue.push(msg);
  }

  private async resetAdapter(): Promise<void> {
    try { await this.adapter.stop(); } catch { /* already gone */ }
    if (this.closed) return;
    this.replayHistory = true;
    this.adapter = this.opts.createAdapter(this.opts.agentType, { interactionMode: 'bypass' });
    this.started = false;
    this.queryStarted = false;
    this.dead = false;
    this.waiters = [];
    this.queue = [];
    await this.prepare();
  }

  async *streamReply(input: FrontTurnInput, signal: AbortSignal): AsyncIterable<string> {
    if (this.closed) return;
    if (this.dead) {
      await this.resetAdapter();
    }
    await this.prepare();
    while (this.turnBusy) {
      if (signal.aborted) return;
      await new Promise<void>((resolve) => this.turnWait.push(resolve));
    }
    if (this.closed || signal.aborted) return;
    this.turnBusy = true;
    const text = assembleUserMessage(input);
    if (this.promptMode) {
      const priming = input.kind === 'priming';
      if (priming) this.seed = input.digest.trim();
      if (input.retag && this.history.length > 0) this.history = this.history.slice(0, -1);
      const turns = [this.seed, this.history.length ? rotationSeed(this.history) : ''].filter(Boolean).join('\n');
      const past = this.replayHistory && !priming && turns ? `<call_history>\n${turns}\n</call_history>\n` : '';
      this.replayHistory = false;
      let spoken = '';
      try {
        for await (const chunk of this.promptTurn(past + text, priming, signal)) {
          spoken += chunk;
          yield chunk;
        }
      } finally {
        if (spoken && !priming) {
          this.history = [...this.history, { userSaid: input.utterance || input.question || input.kind, spoken }]
            .slice(-SESSION_ROTATE_SEED);
        }
        this.releaseTurn();
      }
      return;
    }
    const pending: string[] = [];
    let finished = false;
    let notify: (() => void) | undefined;
    const wake = () => { notify?.(); };

    const onEvent = (e: NormalisedEvent) => {
      if (e.type === 'message') {
        const chunk = String(e.payload.chunk ?? '');
        if (chunk) pending.push(chunk);
        wake();
      } else if (e.type === 'status' && e.payload.status === 'error') {
        this.dead = true;
        finished = true;
        wake();
      } else if (e.type === 'status' && (e.payload.status === 'done' || e.payload.status === 'idle')) {
        finished = true;
        wake();
      }
    };
    const onEnd = () => {
      this.dead = true;
      finished = true;
      wake();
    };
    const emitter = this.adapter.streamEvents();
    emitter.on('event', onEvent);
    emitter.on('end', onEnd);

    try {
      if (!this.queryStarted) {
        this.queryStarted = true;
        void this.adapter.sendPrompt(text).catch(() => { finished = true; wake(); });
      } else {
        this.pushSteer({ text });
      }

      while (!finished) {
        if (signal.aborted) break;
        if (pending.length) {
          yield pending.shift()!;
          continue;
        }
        await new Promise<void>((resolve) => { notify = resolve; });
      }
      if (signal.aborted) {
        while (!finished) {
          pending.length = 0;
          await new Promise<void>((resolve) => { notify = resolve; });
        }
        return;
      }
      while (pending.length) yield pending.shift()!;
    } finally {
      emitter.off('event', onEvent);
      emitter.off('end', onEnd);
      this.releaseTurn();
    }
  }

  private releaseTurn(): void {
    this.turnBusy = false;
    this.turnWait.shift()?.();
  }

  /** One sendPrompt = one turn. The adapter's 'end' fires after every turn here, so it is ignored. */
  private async *promptTurn(text: string, allowEmpty: boolean, signal: AbortSignal): AsyncIterable<string> {
    const adapter = this.adapter;
    const pending: string[] = [];
    let failure: string | undefined;
    let settled = false;
    let said = false;
    let notify: (() => void) | undefined;
    const wake = () => { notify?.(); };
    const fail = (message: string) => {
      // An interrupted turn reports itself as an error; that must not cost the session its memory.
      if (signal.aborted) return;
      failure ??= message.trim().split('\n')[0] || 'The voice model failed.';
      this.dead = true;
      wake();
    };
    const onEvent = (e: NormalisedEvent) => {
      if (e.type === 'message') {
        timer.refresh();
        const chunk = String(e.payload.chunk ?? '');
        if (chunk) pending.push(chunk);
        wake();
      } else if (e.type === 'error') {
        fail(String(e.payload.message ?? ''));
      }
    };
    const emitter = adapter.streamEvents();
    emitter.on('event', onEvent);
    signal.addEventListener('abort', wake);
    const timer = setTimeout(
      () => fail('The voice model did not reply in time.'),
      this.opts.turnTimeoutMs ?? FRONT_TURN_TIMEOUT_MS,
    );
    const turn = adapter.sendPrompt(text)
      .catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)))
      .then(() => { settled = true; wake(); });

    try {
      while (!signal.aborted) {
        if (pending.length) {
          said = true;
          yield pending.shift()!;
          continue;
        }
        if (settled || failure) break;
        await new Promise<void>((resolve) => { notify = resolve; });
      }
      if (signal.aborted) return;
      if (!failure && !said && !allowEmpty) fail('The voice model returned no reply.');
      if (failure) throw new Error(failure);
    } finally {
      clearTimeout(timer);
      if (!settled) {
        void adapter.interruptTurn?.();
        if (!this.dead) {
          let drain: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            turn,
            new Promise<void>((resolve) => { drain = setTimeout(resolve, this.opts.abortDrainMs ?? FRONT_ABORT_DRAIN_MS); }),
          ]);
          clearTimeout(drain);
          if (!settled) this.dead = true;
        }
      }
      signal.removeEventListener('abort', wake);
      emitter.off('event', onEvent);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.dead = true;
    this.pushSteer(null);
    this.turnBusy = false;
    while (this.turnWait.length) this.turnWait.shift()?.();
    try { await this.adapter.stop(); } catch { /* already gone */ }
  }
}

export type DirectTransport = Omit<LlmCleanupTransport, 'systemPrompt'>;

/**
 * Direct LLM front (backend A): one stateless OpenAI-compatible / Gemini call
 * per turn through the sidecar `clean()` client, with prior operator exchanges
 * replayed as <call_history>. History is append-only so the system prompt +
 * earlier turns stay a byte-identical prefix (provider prompt caching); it is
 * trimmed to DIRECT_HISTORY_CAP in one batch only past SESSION_ROTATE_AFTER.
 * ponytail: non-streaming (whole reply yields as one chunk) and the HTTP call is
 * not cancelled on abort (clean() owns its timeout); add a streaming client if
 * first-sentence latency matters.
 */
export class DirectBackend implements FrontBackend {
  private history: HistoryTurn[] = [];
  private seed = '';
  private closed = false;

  constructor(
    private readonly opts: {
      transport: DirectTransport;
      complete?: (cfg: LlmCleanupTransport, text: string) => Promise<string>;
    },
  ) {}

  async *streamReply(input: FrontTurnInput, signal: AbortSignal): AsyncIterable<string> {
    if (this.closed || signal.aborted) return;
    if (input.kind === 'priming') {
      // Rotation seed: keep it as history instead of paying for a discarded reply.
      this.seed = input.digest.trim();
      return;
    }
    if (input.retag && this.history.length > 0) this.history.pop();
    const past = [this.seed, this.history.length ? rotationSeed(this.history, this.history.length) : '']
      .filter(Boolean).join('\n');
    const text = past
      ? `<call_history>\n${past}\n</call_history>\n${assembleUserMessage(input)}`
      : assembleUserMessage(input);
    const reply = await (this.opts.complete ?? clean)(
      { ...this.opts.transport, systemPrompt: FRONT_SYSTEM_PROMPT },
      text,
    );
    if (this.closed || signal.aborted) return;
    if (input.kind === 'utterance') {
      this.history.push({ userSaid: input.utterance, spoken: reply });
      if (this.history.length > SESSION_ROTATE_AFTER) {
        // Batch trim: one cache miss here instead of one per turn.
        this.seed = '';
        this.history = capDirectHistory(this.history);
      }
    }
    yield reply;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export function agentStatusFromLive(status: AgentStatus | undefined): FrontTurnInput['agentStatus'] {
  if (!status) return 'none';
  if (status === 'running' || status === 'waiting' || status === 'error' || status === 'idle' || status === 'done') {
    return status === 'done' ? 'idle' : status;
  }
  return 'none';
}
