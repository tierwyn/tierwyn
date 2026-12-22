import { randomUUID } from 'crypto';
import { mkdirSync } from 'fs';
import { join } from 'path';
import type { AgentAdapter, AgentStatus, LlmCleanupTransport, NormalisedEvent } from '@tierwyn/shared';
import type { AdapterFactoryOpts } from '../registry.js';
import { clean } from '../adapters/whisper.js';
import {
  assembleUserMessage, capDirectHistory, FRONT_SYSTEM_PROMPT, rotationSeed, SESSION_ROTATE_AFTER,
  type HistoryTurn,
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
}

export interface FrontBackend {
  streamReply(input: FrontTurnInput, signal: AbortSignal): AsyncIterable<string>;
  close(): Promise<void>;
  /** Warm the held-open session (adapter.start) without a user turn. */
  prepare?(): Promise<void>;
}

export type CreateAdapter = (agentType: string, opts?: AdapterFactoryOpts) => AgentAdapter;

/**
 * Held-open claude-code textOnly session (backend C).
 * Subsequent turns are fed via getNextSteer so the SDK query stays alive.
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

  constructor(
    private readonly opts: {
      createAdapter: CreateAdapter;
      model: string;
      cwd: string;
    },
  ) {
    this.adapter = opts.createAdapter('claude-code', { interactionMode: 'bypass' });
  }

  async prepare(): Promise<void> {
    if (this.started) return;
    mkdirSync(this.opts.cwd, { recursive: true });
    await this.adapter.start({
      sessionId: randomUUID(),
      conversationId: '',
      cwd: this.opts.cwd,
      model: this.opts.model,
      textOnly: true,
      textOnlySystemPrompt: FRONT_SYSTEM_PROMPT,
      getNextSteer: () => this.pull(),
    });
    this.started = true;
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
    this.adapter = this.opts.createAdapter('claude-code', { interactionMode: 'bypass' });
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
      this.turnBusy = false;
      const next = this.turnWait.shift();
      next?.();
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
