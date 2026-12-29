import { decideIncomingTurn, type TurnGateAction, type VoiceTurnKind } from './turnGate.js';

export interface QueuedUtterance<TAudio> {
  audio: TAudio;
  durationSec?: number;
  /** Capped VAD segment: post with hold=1 so it becomes prefix, not a turn. */
  hold?: boolean;
  /** This utterance decides a send held by `SendWindow.pause()`. */
  releaseSend?: boolean;
  /** Confirm the reply target after an announcement (or a follow-up to one). */
  guard?: boolean;
  /** Held segment of this push-to-talk recording, so a cancel can drop it. */
  rec?: number;
  /** JSON mic measurements for the server's call log. */
  mic?: string;
}

export type DrainNext<TAudio> =
  | { kind: 'utterance'; item: QueuedUtterance<TAudio> }
  | { kind: 'report' }
  | { kind: 'btw'; btwId: string };

export interface OfferResult {
  action: TurnGateAction;
  /** Present when this offer should be posted now (`send` or `barge`). */
  token?: number;
}

/**
 * Client turn queue: utterances store audio only; the W prefix is applied
 * by the caller at dispatch. In-flight is a generation token so abort never
 * leaves the call stuck with a stale in-flight kind.
 */
export class VoiceTurnQueue<TAudio = Blob> {
  private generation = 0;
  private inFlight: { token: number; kind: VoiceTurnKind; decided?: boolean } | null = null;
  private audio: QueuedUtterance<TAudio>[] = [];
  private report = false;
  private btwIds: string[] = [];

  get inFlightKind(): VoiceTurnKind | null {
    return this.inFlight?.kind ?? null;
  }

  /**
   * The turn in flight carries operator audio the server has not decided on
   * yet. Aborting it would lose those words, so a barge-in must not.
   */
  get holdsSpeech(): boolean {
    return this.inFlight?.kind === 'utterance' && !this.inFlight.decided;
  }

  /** The decision for this turn arrived: only its spoken reply is left to abort. */
  markDecided(token: number): void {
    if (this.inFlight?.token === token) this.inFlight.decided = true;
  }

  /** A report is posted or queued: its reply has not been spoken yet. */
  get reportPending(): boolean {
    return this.report || this.inFlightKind === 'report';
  }

  get pendingCount(): number {
    return this.audio.length + (this.report ? 1 : 0) + this.btwIds.length;
  }

  offer(kind: VoiceTurnKind, ttsPlaying: boolean): OfferResult {
    const action = decideIncomingTurn(kind, this.inFlightKind, ttsPlaying && !this.holdsSpeech);
    if (action === 'skip' || action === 'queue') return { action };
    if (action === 'barge') this.invalidate();
    const token = this.begin(kind);
    return { action, token };
  }

  enqueueAudio(item: QueuedUtterance<TAudio>): void {
    this.audio.push({
      audio: item.audio,
      durationSec: item.durationSec,
      ...(item.hold ? { hold: true } : {}),
      ...(item.releaseSend ? { releaseSend: true } : {}),
      ...(item.guard ? { guard: true } : {}),
      ...(item.rec != null ? { rec: item.rec } : {}),
    });
  }

  dropRecording(rec: number): void {
    this.audio = this.audio.filter((a) => a.rec !== rec);
  }

  enqueueReport(): void {
    this.report = true;
  }

  enqueueBtw(btwId: string): void {
    if (!this.btwIds.includes(btwId)) this.btwIds.push(btwId);
  }

  /**
   * Drop the in-flight turn. If `drain` is true, return the next queued item
   * so the caller can post it. Queued items keep no prefix.
   */
  abort(opts: { drain?: boolean } = { drain: true }): DrainNext<TAudio> | null {
    this.invalidate();
    if (opts.drain === false) return null;
    return this.shiftNext();
  }

  /** Finish this token. Mismatched tokens (already aborted) are ignored. */
  finish(token: number): DrainNext<TAudio> | null {
    if (!this.inFlight || this.inFlight.token !== token) return null;
    this.inFlight = null;
    return this.shiftNext();
  }

  owns(token: number): boolean {
    return this.inFlight?.token === token;
  }

  reset(): void {
    this.invalidate();
    this.audio = [];
    this.report = false;
    this.btwIds = [];
  }

  private invalidate(): void {
    this.inFlight = null;
    this.generation += 1;
  }

  private begin(kind: VoiceTurnKind): number {
    const token = ++this.generation;
    this.inFlight = { token, kind };
    return token;
  }

  private shiftNext(): DrainNext<TAudio> | null {
    const item = this.audio.shift();
    if (item) return { kind: 'utterance', item };
    if (this.report) {
      this.report = false;
      return { kind: 'report' };
    }
    const btwId = this.btwIds.shift();
    if (btwId) return { kind: 'btw', btwId };
    return null;
  }
}

/** Prefix is always the live pending prefix, never a value stored on the queue. */
export function prefixAtDispatch(pendingPrefix: string): string | undefined {
  const t = pendingPrefix.trim();
  return t ? pendingPrefix : undefined;
}

/**
 * Caption only the words that are new in this turn.
 * A flush of an already-shown prefix returns null so the line is not printed again.
 */
export function captionAfterPrefix(heard: string, sentPrefix: string | undefined, flush = false): string | null {
  const h = heard.trim();
  const p = sentPrefix?.trim() ?? '';
  if (!h) return null;
  if (!p) return h;
  if (flush && h === p) return null;
  if (h.startsWith(p)) {
    const rest = h.slice(p.length).trim();
    return rest || null;
  }
  return h;
}
