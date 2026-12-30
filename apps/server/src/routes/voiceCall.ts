/**
 * Voice-call REST: cookie-only start / turn / end.
 * Up to three in-memory calls per process (one live + held). NDJSON per turn. No DB rows.
 */
import type { Express, Request, Response, NextFunction } from 'express';
import type { Database } from 'better-sqlite3';
import multer from 'multer';
import { randomUUID } from 'crypto';
import { rmSync } from 'fs';
import { tmpdir } from 'os';
import { extname, join } from 'path';
import { agentDisplayName, voiceCallName, type AgentStatus, type AgentUsageAgentView, type Project, type VoiceCallFlag, type TranscriptEvent, type WhisperModel } from '@tierwyn/shared';
import { catalogue } from '../catalogue.js';
import { registry } from '../registry.js';
import { rejectBearer } from '../auth/rejectBearer.js';
import { getVoiceSettings, listDirectLlmProfiles } from '../repositories/settings.js';
import { advanceVoiceHeardTs, getConversation, getVoiceHeardTs } from '../repositories/conversations.js';
import { getProject } from '../repositories/projects.js';
import { listEventsForConversation } from '../repositories/events.js';
import { transcribeBuffer } from './transcribe.js';
import {
  SessionBackend,
  DirectBackend,
  type DirectTransport,
  agentStatusFromLive,
  type CreateAdapter,
  type FrontBackend,
  type FrontTurnInput,
} from '../voiceCall/backend.js';
import { createFrontParser, type FrontDecision } from '../voiceCall/frontParse.js';
import { readingForDecision } from '../voiceCall/reading.js';
import { isTrailingHold } from '../voiceCall/trailingHold.js';
import { isScratchThat } from '../voiceCall/scratchThat.js';
import {
  confirmPromptSay,
  guardPromptSay,
  matchConfirmReply,
  shouldConfirm,
  type ConfidenceStats,
} from '../voiceCall/confidence.js';
import { getSuperByConversationId } from '../repositories/super.js';
import { getBtw } from '../repositories/btw.js';
import { redactAll } from '../secrets/redactAll.js';
import type { StartBtwResult } from './btw.js';
import { clipTail, digestEvents, helloBrief, progressWorthy, stripDigestTags } from '../voiceCall/digest.js';
import { buildFacts, kickUsageFetch, pendingApprovals, type UsageCache } from '../voiceCall/facts.js';
import { pickupWindow } from '../voiceCall/pickup.js';
import { isHallucination } from '../voiceCall/hallucination.js';
import { buildWhisperPrompt, isLowYieldTranscript } from '../voiceCall/vocab.js';
import { joinHeldPrefix } from '../voiceCall/prefixJoin.js';
import {
  SESSION_ROTATE_AFTER,
  callContextLine,
  rotationSeed,
  type HistoryTurn,
} from '../voiceCall/prompt.js';
import {
  logVoiceCallTurn,
  parseMicStats,
  sweepVoiceCallLogs,
  type JournalTag,
} from '../voiceCall/callLog.js';

const MAX_AUDIO_BYTES = 2 * 1024 * 1024;
export const VOICE_CALL_IDLE_MS = 10 * 60_000;
export const VOICE_CALL_COLD_TTL_MS = 12 * 60 * 60 * 1000;
export const MAX_VOICE_CALLS = 3;

const upload = multer({
  storage: multer.diskStorage({
    destination: tmpdir(),
    filename: (_req, file, cb) => cb(null, `${randomUUID()}${extname(file.originalname) || '.wav'}`),
  }),
  limits: { fileSize: MAX_AUDIO_BYTES, files: 1 },
});

export interface VoiceCallLiveStatus {
  status: FrontTurnInput['agentStatus'];
  ageSec?: number;
}

export interface VoiceCallRouteDeps {
  getDb: () => Database;
  dataDir: string;
  createAdapter?: CreateAdapter;
  createBackend?: (opts: { agentType: string; model: string; cwd: string; createAdapter: CreateAdapter }) => FrontBackend;
  transcribe?: (opts: {
    inputPath: string;
    model: WhisperModel;
    language?: string;
    prompt?: string;
    jsonFull?: boolean;
    signal?: AbortSignal;
  }) => Promise<{ text: string; minP?: number; meanP?: number; lowTokens?: string[]; low?: boolean }>;
  idleMs?: number;
  /** How long a hibernated call is kept. Default VOICE_CALL_COLD_TTL_MS (12 h). */
  coldTtlMs?: number;
  now?: () => number;
  getLiveStatus?: (conversationId: string) => VoiceCallLiveStatus | undefined;
  /** Test seam. Default SESSION_ROTATE_AFTER (12). */
  rotateAfter?: number;
  usageForAgent?: (agentType: string) => Promise<AgentUsageAgentView | undefined>;
  /** Test seam forwarded to buildFacts.git. */
  factsGit?: (cwd: string, args: readonly string[]) => Promise<string>;
  startBtw?: (conversationId: string, question: string) => StartBtwResult;
  btwReady?: () => boolean;
  /** Forward a voice prompt into the call's conversation (steer a live turn or
   *  start one from the last session profile). Used when the operator is viewing
   *  another chat, so the on-screen composer can't be the dispatch path. */
  sendToConversation?: (
    conversationId: string,
    text: string,
    voiceCall: VoiceCallFlag,
  ) => { delivered: 'steered' | 'new_turn' | 'dropped'; queued?: boolean };
}

type NdjsonLine =
  | { t: 'heard'; text: string }
  | { t: 'decision'; forward: boolean; text: string; wait?: true; reading?: string; readOnly?: true; btwId?: string; confirm?: true; cancelSend?: true; ignored?: true }
  | { t: 'say'; text: string }
  | { t: 'done' }
  | { t: 'dropped' }
  | { t: 'error'; message: string };

interface CallState {
  callId: string;
  /** First callId; never changes across resumes. Journal + JSONL key. */
  logId: string;
  conversationId: string;
  backend: FrontBackend;
  history: HistoryTurn[];
  exchangeCount: number;
  lastReportTs: number | null;
  /** Newest event actually read aloud; mirrors conversations.voice_heard_ts so it outlives the call. */
  heardTs: number | null;
  /** Newest event when a progress update or an answer was last spoken: it may have covered the reply in part. */
  toldTs: number | null;
  lastProgressTs: number;
  lastActivity: number;
  turnChain: Promise<void>;
  turnAbort: AbortController | null;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Agent running the session front. Fixed for the life of the call. */
  agentType: string;
  model: string;
  cwd: string;
  /** Set when the call runs on the Direct LLM front (backend A). */
  direct?: DirectTransport;
  rotating: boolean;
  pendingConfirm: { text: string; reading?: string; readOnly?: true; btw?: true } | null;
  pendingBtw: Map<string, string>;
  cold: boolean;
  /** Per-call quota snapshot; filled by a background fetch, never awaited on the turn. */
  usageCache: UsageCache;
}

function isWhisperModel(v: unknown): v is WhisperModel {
  return v === 'base' || v === 'small' || v === 'medium';
}

function factsEligible(project: Project | undefined, db: Database, convId: string): project is Project {
  return Boolean(
    project
    && project.rootPath
    && !project.remoteHostId
    && project.kind !== 'isolated'
    && !project.system
    && !getSuperByConversationId(db, convId),
  );
}

function quoteSnippet(raw: string): string {
  const collapsed = stripDigestTags(redactAll(raw)).replace(/\s+/g, ' ').trim();
  const clipped = collapsed.length > 80 ? `${collapsed.slice(0, 79).trimEnd()}…` : collapsed;
  return JSON.stringify(clipped);
}

function buildLastRequest(opts: {
  priorConfirm: CallState['pendingConfirm'];
  history: HistoryTurn[];
  events: TranscriptEvent[];
  pendingSend: boolean;
}): string | undefined {
  if (opts.priorConfirm) {
    return `${quoteSnippet(opts.priorConfirm.text)} — not sent; you asked and did not get a yes`;
  }
  for (let i = opts.history.length - 1; i >= 0; i--) {
    const h = opts.history[i]!;
    if (!h.outcome) continue;
    const q = quoteSnippet(h.userSaid);
    if (h.outcome === 'lookup') return `${q} — side lookup started, not sent to the agent`;
    if (h.outcome === 'not_sent') return `${q} — not sent to the agent`;
    const entryTs = h.ts ?? 0;
    const delivered = opts.events.some(
      (e) => (e.type === 'prompt' || e.type === 'steer')
        && e.ts >= entryTs
        && Boolean((e.payload as { voiceCall?: unknown }).voiceCall),
    );
    if (delivered) return `${q} — delivered to the agent`;
    if (opts.pendingSend) return `${q} — about to be sent`;
    return `${q} — handed over, delivery not confirmed`;
  }
  return undefined;
}

function lastAgentTypeForEvents(events: TranscriptEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const pid = events[i]?.agentProfileId;
    if (!pid) continue;
    const profile = catalogue.getProfile(pid);
    if (profile?.agentType) return profile.agentType;
  }
  return undefined;
}

/** Direct LLM transport for `backend: 'direct'`, or undefined → session fallback.
 *  Never on isolated / Super inbox conversations (no cloud front there, Q5). */
function resolveDirectTransport(db: Database, conversationId: string, projectId: string): DirectTransport | undefined {
  const settings = getVoiceSettings(db).call;
  if (settings.backend !== 'direct') return undefined;
  if (getProject(db, projectId)?.kind === 'isolated' || getSuperByConversationId(db, conversationId)) return undefined;
  const p = listDirectLlmProfiles(db).find((x) => x.id === settings.directProfileId);
  if (!p?.configured) return undefined;
  return {
    provider: p.provider, baseUrl: p.baseUrl, apiKey: p.apiKey,
    model: settings.directModel?.trim() || p.model, timeoutSecs: p.timeoutSecs,
  };
}

function resolveSessionFront(
  db: Database, conversationId: string, projectId: string,
): { agentType: string; model: string } | { error: string } {
  const id = getVoiceSettings(db).call.sessionProfileId;
  if (id) {
    const named = catalogue.getProfile(id);
    const agentType = named?.agentType ?? id.split(':')[0]!;
    if (agentType === 'claude-code') {
      if (named?.enabled && named.model) return { agentType, model: named.model };
    } else if (agentType === 'pi' || agentType === 'deepseek') {
      // Private Assistant and Super chats stay on Claude, whatever the operator picked.
      if (getProject(db, projectId)?.kind !== 'isolated' && !getSuperByConversationId(db, conversationId)) {
        if (named?.enabled && named.model) return { agentType, model: named.model };
        return { error: 'The selected voice model is not available. Pick another in Settings → Voice.' };
      }
    }
  }
  const haiku = catalogue.listProfiles().find(
    (p) => p.agentType === 'claude-code' && /haiku/i.test(`${p.id} ${p.model} ${p.label}`),
  );
  if (haiku?.model) return { agentType: 'claude-code', model: haiku.model };
  return { error: 'No enabled Claude Code Haiku profile. Enable one in Settings → Agents.' };
}

/** Turns to wait after a failed session rotation. */
const ROTATE_RETRY_AFTER = 3;

function writeNdjson(res: Response, line: NdjsonLine): void {
  if (res.writableEnded) return;
  res.write(`${JSON.stringify(line)}\n`);
}

function sttStatsFrom(result: {
  minP?: number;
  meanP?: number;
  lowTokens?: string[];
  low?: boolean;
}): ConfidenceStats {
  return {
    minP: result.minP,
    meanP: result.meanP,
    lowTokens: result.lowTokens ?? [],
    low: result.low === true || (result.lowTokens?.length ?? 0) > 0
      || (result.meanP != null && result.meanP < 0.55),
  };
}

export function registerVoiceCallRoutes(app: Express, deps: VoiceCallRouteDeps): void {
  const idleMs = deps.idleMs ?? VOICE_CALL_IDLE_MS;
  const coldTtlMs = deps.coldTtlMs ?? VOICE_CALL_COLD_TTL_MS;
  const now = deps.now ?? Date.now;
  const createAdapter: CreateAdapter = deps.createAdapter
    ?? ((type, opts) => registry.create(type, opts));
  const transcribeFn = deps.transcribe ?? transcribeBuffer;
  const makeBackend = (
    { agentType, model, cwd, direct }: Pick<CallState, 'agentType' | 'model' | 'cwd' | 'direct'>,
  ): FrontBackend => {
    if (deps.createBackend) return deps.createBackend({ agentType, model, cwd, createAdapter });
    if (direct) return new DirectBackend({ transport: direct });
    return new SessionBackend({ createAdapter, agentType, model, cwd });
  };

  const calls = new Map<string, CallState>();
  /** Ids this process retired. Any other unknown id is from before a restart, and the browser may reopen it. */
  const retired = new Set<string>();
  let startChain: Promise<void> = Promise.resolve();

  function isLive(call: CallState): boolean {
    return calls.get(call.callId) === call;
  }

  function armIdle(call: CallState): void {
    if (call.idleTimer) clearTimeout(call.idleTimer);
    const delay = call.cold ? coldTtlMs : idleMs;
    call.idleTimer = setTimeout(() => {
      const live = deps.getLiveStatus?.(call.conversationId);
      if (live?.status === 'running' || live?.status === 'waiting') {
        armIdle(call);
        return;
      }
      if (call.cold) {
        void endCall(call);
        return;
      }
      hibernate(call);
    }, delay);
    call.idleTimer.unref?.();
  }

  function hibernate(call: CallState): void {
    const fired = call.idleTimer;
    const run = async (): Promise<void> => {
      if (!isLive(call) || call.idleTimer !== fired) return;
      const next = makeBackend(call);
      const old = call.backend;
      call.backend = next;
      call.cold = true;
      call.exchangeCount = 0;
      call.pendingConfirm = null;
      try { await old.close(); } catch { /* already gone */ }
      armIdle(call);
    };
    call.turnChain = call.turnChain.then(run, run);
  }

  async function warmIfCold(call: CallState, signal: AbortSignal): Promise<void> {
    if (!call.cold) return;
    if (call.history.length > 0) {
      for await (const _ of call.backend.streamReply({
        utterance: '',
        kind: 'priming',
        digest: rotationSeed(call.history),
        agentStatus: 'none',
      }, signal)) {
        /* discard priming reply */
      }
    }
    if (signal.aborted) return;
    call.cold = false;
    armIdle(call);
  }

  async function endCall(call: CallState): Promise<void> {
    retired.add(call.callId);
    if (calls.get(call.callId) === call) calls.delete(call.callId);
    if (call.idleTimer) clearTimeout(call.idleTimer);
    call.pendingBtw.clear();
    call.turnAbort?.abort();
    try { await call.backend.close(); } catch { /* already gone */ }
  }

  function requireCall(req: Request, res: Response): CallState | undefined {
    const callId = String(req.params.callId ?? '');
    const call = calls.get(callId);
    if (!call) {
      res.status(404).json({ error: 'no active call', ...(retired.has(callId) ? {} : { code: 'call_lost' }) });
      return undefined;
    }
    return call;
  }

  async function rotateIfNeeded(call: CallState): Promise<void> {
    const limit = deps.rotateAfter ?? SESSION_ROTATE_AFTER;
    if (call.rotating || call.exchangeCount < limit) return;
    call.rotating = true;
    const seed = rotationSeed(call.history);
    const next = makeBackend(call);
    try {
      await next.prepare?.();
      if (!isLive(call)) {
        try { await next.close(); } catch { /* */ }
        return;
      }
      const ac = new AbortController();
      for await (const _ of next.streamReply({
        utterance: '',
        kind: 'priming',
        digest: seed,
        agentStatus: 'none',
      }, ac.signal)) {
        /* discard priming reply */
      }
      if (!isLive(call)) {
        try { await next.close(); } catch { /* */ }
        return;
      }
      const old = call.backend;
      call.backend = next;
      call.exchangeCount = 0;
      try { await old.close(); } catch { /* */ }
    } catch {
      // Keep the old backend, and give it a few turns before trying again: each try can hold up the caller.
      call.exchangeCount = Math.max(0, limit - ROTATE_RETRY_AFTER);
      try { await next.close(); } catch { /* */ }
    } finally {
      call.rotating = false;
    }
  }

  app.post('/voice-call/start', async (req: Request, res: Response) => {
    if (rejectBearer(req, res)) return;
    const conversationId = typeof req.body?.conversationId === 'string'
      ? req.body.conversationId.trim()
      : '';
    if (!conversationId) {
      res.status(400).json({ error: 'conversationId required' });
      return;
    }
    const db = deps.getDb();
    const conv = getConversation(db, conversationId);
    if (!conv) {
      res.status(404).json({ error: 'conversation not found' });
      return;
    }

    const runStart = async (): Promise<void> => {
      try { sweepVoiceCallLogs(deps.dataDir); } catch { /* best-effort */ }
      const keepRaw = req.body?.keep;
      const keepIds = Array.isArray(keepRaw)
        ? keepRaw.filter((x): x is string => typeof x === 'string')
        : [];
      const resumeId = typeof req.body?.resume === 'string' ? req.body.resume : '';
      const found = resumeId ? calls.get(resumeId) : undefined;
      const hit = found && found.conversationId === conversationId ? found : undefined;
      const kept = [...calls.values()].filter(
        (c) => keepIds.includes(c.callId) && c.conversationId !== conversationId && c !== hit,
      );
      if (kept.length + 1 > MAX_VOICE_CALLS) {
        if (!res.headersSent) {
          res.status(409).json({ error: 'Three calls are already open.', code: 'call_limit' });
        }
        return;
      }
      if (hit) {
        if (req.aborted || res.destroyed) return;
        calls.delete(hit.callId);
        retired.add(hit.callId);
        hit.callId = randomUUID();
        calls.set(hit.callId, hit);
        hit.pendingConfirm = null;
        hit.lastActivity = now();
        armIdle(hit);
        const keptIds = new Set(kept.map((c) => c.callId));
        keptIds.add(hit.callId);
        for (const existing of [...calls.values()]) {
          if (!keptIds.has(existing.callId)) await endCall(existing);
        }
        res.json({ callId: hit.callId, resumed: true });
        return;
      }
      // `direct` with no configured profile (or on an isolated / Super chat) falls back to the session front.
      const direct = resolveDirectTransport(db, conversationId, conv.projectId);
      const resolved = direct
        ? { agentType: 'claude-code', model: direct.model }
        : resolveSessionFront(db, conversationId, conv.projectId);
      if ('error' in resolved) {
        if (!res.headersSent) res.status(400).json({ error: resolved.error });
        return;
      }
      const { agentType, model } = resolved;
      const cwd = join(deps.dataDir, 'voice-call-cwd');
      const backend = makeBackend({ agentType, model, cwd, direct });
      try {
        await backend.prepare?.();
      } catch (err) {
        try { await backend.close(); } catch { /* */ }
        if (!res.headersSent) {
          res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      if (req.aborted || res.destroyed) {
        try { await backend.close(); } catch { /* */ }
        return;
      }
      const keptIds = new Set(kept.map((c) => c.callId));
      for (const existing of [...calls.values()]) {
        if (!keptIds.has(existing.callId)) await endCall(existing);
      }
      const callId = randomUUID();
      const heardTs = getVoiceHeardTs(db, conversationId);
      const call: CallState = {
        callId,
        logId: callId,
        conversationId,
        backend,
        history: [],
        exchangeCount: 0,
        lastReportTs: heardTs,
        heardTs,
        toldTs: null,
        lastProgressTs: now(),
        lastActivity: now(),
        turnChain: Promise.resolve(),
        turnAbort: null,
        idleTimer: undefined,
        agentType,
        model,
        cwd,
        direct,
        rotating: false,
        pendingConfirm: null,
        pendingBtw: new Map(),
        cold: false,
        usageCache: {},
      };
      calls.set(call.callId, call);
      armIdle(call);
      res.json({ callId: call.callId, resumed: false });
    };

    const queued = startChain.then(runStart, runStart);
    startChain = queued.then(() => undefined, () => undefined);
    await queued;
  });

  const markHeard = (call: CallState, ts: number): void => {
    call.heardTs = Math.max(call.heardTs ?? 0, ts);
    call.lastReportTs = Math.max(call.lastReportTs ?? 0, ts);
    advanceVoiceHeardTs(deps.getDb(), call.conversationId, ts);
  };

  const maybeMultipart = (req: Request, res: Response, next: NextFunction): void => {
    const ct = String(req.headers['content-type'] ?? '');
    if (!ct.includes('multipart/form-data')) {
      next();
      return;
    }
    upload.single('audio')(req, res, (err: unknown) => {
      if (err) {
        const code = (err as { code?: string }).code;
        if (code === 'LIMIT_FILE_SIZE') {
          res.status(400).json({ error: 'audio too large (max 2 MB)' });
          return;
        }
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
        return;
      }
      next();
    });
  };

  app.post('/voice-call/:callId/turn', maybeMultipart, async (req: Request, res: Response) => {
    if (rejectBearer(req, res)) return;
    const call = requireCall(req, res);
    if (!call) return;

    let disconnected = false;
    const markDisconnected = () => { disconnected = true; };
    res.on('close', markDisconnected);
    req.on('aborted', markDisconnected);

    const run = async (): Promise<void> => {
      if (disconnected || res.destroyed || req.aborted || !isLive(call)) return;
      const ac = new AbortController();
      call.turnAbort = ac;
      const onDisconnect = () => { if (!res.writableEnded) ac.abort(); };
      res.on('close', onDisconnect);
      req.on('aborted', onDisconnect);
      const file = (req as Request & { file?: Express.Multer.File }).file;
      const t0 = now();
      let sttMs: number | undefined;
      let frontMs: number | undefined;
      let whisperPrompt = '';
      let durationSec: number | undefined;
      let sttModel: string | undefined;
      let sttLang: string | undefined;
      let prefixLen = 0;
      let vocabLen = 0;
      let frontRaw = '';
      let digestLen: number | undefined;
      let heardForLog = '';
      try {
        call.lastActivity = now();
        armIdle(call);

        const body = (req.body ?? {}) as Record<string, unknown>;
        const kindRaw = typeof body.kind === 'string' ? body.kind.trim().toLowerCase() : '';
        const isFlush = kindRaw === 'flush';
        const kind: FrontTurnInput['kind'] =
          kindRaw === 'report' ? 'report'
            : kindRaw === 'hello' ? 'hello'
              : kindRaw === 'progress' ? 'progress'
                : kindRaw === 'btw' ? 'btw'
                  : 'utterance';
        const journalKind = isFlush ? 'flush' : kind;
        const prefix = typeof body.prefix === 'string' ? body.prefix : '';
        prefixLen = prefix.length;

        const db = deps.getDb();
        const callSettings = getVoiceSettings(db).call;
        const debugLog = callSettings.debugLog !== false;
        const events = listEventsForConversation(db, call.conversationId);
        const conv = getConversation(db, call.conversationId);
        const project = conv ? getProject(db, conv.projectId) : undefined;

        let factsPromise: Promise<string> | undefined;
        if (
          (kind === 'utterance' || kind === 'hello')
          && factsEligible(project, db, call.conversationId)
        ) {
          const agentType = lastAgentTypeForEvents(events);
          if (agentType && deps.usageForAgent) {
            kickUsageFetch(
              call.usageCache,
              () => deps.usageForAgent!(agentType),
              now,
            );
          }
          factsPromise = buildFacts({
            root: project.rootPath,
            events,
            usageView: call.usageCache.view,
            ...(deps.factsGit ? { git: deps.factsGit } : {}),
          });
        }

        const emitLog = (tag: JournalTag, extra: {
          heard?: string;
          decision?: unknown;
          forward?: boolean;
          reading?: string;
          tagMiss?: number;
        } = {}): void => {
          const miss = extra.tagMiss != null && extra.tagMiss > 0 ? extra.tagMiss : undefined;
          try {
            logVoiceCallTurn({
              dataDir: deps.dataDir,
              callId: call.logId,
              debugLog,
              journal: {
                kind: journalKind,
                durationSec: Number.isFinite(durationSec) ? durationSec : undefined,
                sttModel,
                sttLang,
                sttMs,
                tag,
                frontMs,
                totalMs: now() - t0,
                prefixLen,
                vocabLen,
                callId: call.logId,
                ...(miss ? { tagMiss: miss } : {}),
              },
              content: {
                ts: now(),
                kind: journalKind,
                heard: extra.heard ?? (heardForLog || undefined),
                prefix: prefix || undefined,
                durationSec: Number.isFinite(durationSec) ? durationSec : undefined,
                sttMs,
                whisperPrompt: whisperPrompt || undefined,
                frontRaw: frontRaw || undefined,
                decision: extra.decision,
                reading: extra.reading,
                digestLen,
                forward: extra.forward,
                ...(miss ? { tagMiss: miss } : {}),
                mic: parseMicStats(body.mic),
              },
            });
          } catch { /* journal/log never fail the turn */ }
        };

        let heard = '';
        let sttStats: ConfidenceStats = { lowTokens: [], low: false };
        const confirmEnabled = callSettings.confirmLowConfidence !== false;
        if (isFlush) {
          heard = prefix.trim();
          if (!heard) {
            res.status(400).json({ error: 'prefix required' });
            return;
          }
          heardForLog = heard;
        } else if (kind === 'utterance') {
          if (!file) {
            res.status(400).json({ error: 'audio upload required' });
            return;
          }
          const model: WhisperModel = isWhisperModel(body.model)
            ? body.model
            : callSettings.whisperModel;
          sttModel = model;
          sttLang = callSettings.language;
          whisperPrompt = buildWhisperPrompt({
            vocabulary: callSettings.vocabulary,
            projectName: project?.name,
            conversationTitle: conv?.title,
            agentLabels: [...new Set(catalogue.listProfiles().map((p) => agentDisplayName(p.agentType)))],
            events,
            prefix,
          });
          vocabLen = whisperPrompt.length;
          durationSec = typeof body.durationSec === 'number'
            ? body.durationSec
            : typeof body.durationSec === 'string'
              ? Number(body.durationSec)
              : undefined;
          const clipSec = Number.isFinite(durationSec) ? durationSec : undefined;
          const sttStarted = now();
          try {
            const transcribeOnce = (prompt?: string) => transcribeFn({
              inputPath: file.path,
              model,
              language: callSettings.language,
              ...(prompt ? { prompt } : {}),
              jsonFull: confirmEnabled,
              signal: ac.signal,
            });
            const result = await transcribeOnce(whisperPrompt);
            heard = result.text.trim();
            sttStats = sttStatsFrom(result);
            if (whisperPrompt && isLowYieldTranscript(heard, clipSec)) {
              try {
                const retry = await transcribeOnce();
                heard = retry.text.trim();
                sttStats = sttStatsFrom(retry);
              } catch {
                if (ac.signal.aborted) return;
                // Keep the first-pass transcript rather than failing the turn.
              }
            }
          } catch (err) {
            if (ac.signal.aborted) return;
            res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
            return;
          }
          sttMs = now() - sttStarted;
          if (isHallucination(heard, clipSec, whisperPrompt)) {
            res.setHeader('Content-Type', 'application/x-ndjson');
            writeNdjson(res, { t: 'dropped' });
            res.end();
            emitLog('dropped', { heard, decision: { t: 'dropped' } });
            return;
          }
          heard = joinHeldPrefix(prefix, heard);
          heardForLog = heard;
        }

        if (ac.signal.aborted) return;

        let progressFresh: typeof events | undefined;
        if (kind === 'progress') {
          progressFresh = events.filter((e) => e.ts > call.lastProgressTs);
          if (!progressWorthy(progressFresh)) {
            res.setHeader('Content-Type', 'application/x-ndjson');
            writeNdjson(res, { t: 'dropped' });
            res.end();
            emitLog('dropped', { decision: { t: 'dropped' } });
            return;
          }
          call.lastProgressTs = progressFresh[progressFresh.length - 1]!.ts;
        }

        let reportSince: typeof events | undefined;
        let earlierAfter: number | undefined;
        if (kind === 'report') {
          const heardRaw = body.heardTs;
          const heardTs = typeof heardRaw === 'number' && Number.isFinite(heardRaw)
            ? Math.min(heardRaw, now())
            : undefined;
          const window = pickupWindow(events, {
            lastReportTs: call.lastReportTs,
            ...(heardTs != null ? { heardTs } : {}),
            ...(body.ifFresh === true ? { ifFresh: true as const } : {}),
            ...(body.replay === true ? { replay: true as const } : {}),
          });
          if (window == null) {
            res.setHeader('Content-Type', 'application/x-ndjson');
            writeNdjson(res, { t: 'dropped' });
            res.end();
            emitLog('dropped', { decision: { t: 'dropped' } });
            return;
          }
          reportSince = window;
          if (body.ifFresh === true && (call.lastReportTs != null || heardTs != null)) {
            earlierAfter = Math.max(call.lastReportTs ?? 0, heardTs ?? 0);
          }
        }

        let btwQuestion: string | undefined;
        let btwAnswer: string | undefined;
        if (kind === 'btw') {
          const btwId = typeof body.btwId === 'string' ? body.btwId.trim() : '';
          if (!btwId || !call.pendingBtw.has(btwId)) {
            res.setHeader('Content-Type', 'application/x-ndjson');
            writeNdjson(res, { t: 'dropped' });
            res.end();
            emitLog('dropped', { decision: { t: 'dropped' } });
            return;
          }
          btwQuestion = call.pendingBtw.get(btwId)!;
          const row = getBtw(db, btwId);
          if (!row || row.parentConvId !== call.conversationId) {
            call.pendingBtw.delete(btwId);
            res.setHeader('Content-Type', 'application/x-ndjson');
            writeNdjson(res, { t: 'dropped' });
            res.end();
            emitLog('dropped', { decision: { t: 'dropped' } });
            return;
          }
          if (row.status === 'asking') {
            res.setHeader('Content-Type', 'application/x-ndjson');
            writeNdjson(res, { t: 'dropped' });
            res.end();
            emitLog('dropped', { decision: { t: 'dropped' } });
            return;
          }
          call.pendingBtw.delete(btwId);
          if (row.status === 'error' || !row.answer?.trim()) {
            const apology = "I couldn't check that, sorry.";
            res.setHeader('Content-Type', 'application/x-ndjson');
            res.setHeader('Cache-Control', 'no-cache');
            res.flushHeaders?.();
            writeNdjson(res, { t: 'say', text: apology });
            writeNdjson(res, { t: 'done' });
            res.end();
            emitLog('N', {
              heard: btwQuestion,
              decision: { forward: false, text: '' },
              forward: false,
            });
            call.history.push({ userSaid: btwQuestion, spoken: apology, tag: 'N' });
            call.exchangeCount += 1;
            await rotateIfNeeded(call);
            return;
          }
          btwAnswer = row.answer;
          heardForLog = btwQuestion;
        }

        const tryStartBtw = (questionText: string): { ok: true; btwId: string } | { ok: false } => {
          if (deps.btwReady?.() && deps.startBtw) {
            const started = deps.startBtw(call.conversationId, questionText);
            if (started.ok) {
              call.pendingBtw.set(started.btwId, questionText);
              return { ok: true, btwId: started.btwId };
            }
          }
          return { ok: false };
        };

        const holdRaw = body.hold;
        const hold = holdRaw === true || holdRaw === 1 || holdRaw === '1' || holdRaw === 'true';

        res.setHeader('Content-Type', 'application/x-ndjson');
        res.setHeader('Cache-Control', 'no-cache');
        res.flushHeaders?.();

        if (kind === 'utterance') writeNdjson(res, { t: 'heard', text: heard });

        const priorConfirm = call.pendingConfirm;
        if (call.pendingConfirm && kind === 'utterance') {
          const reply = matchConfirmReply(heard);
          if (reply === 'yes') {
            const held = call.pendingConfirm;
            call.pendingConfirm = null;
            const reading = held.reading;
            if (held.btw) {
              const started = tryStartBtw(reading ?? held.text);
              if (started.ok) {
                const ack = 'Let me check.';
                writeNdjson(res, { t: 'decision', forward: false, text: '', btwId: started.btwId });
                writeNdjson(res, { t: 'say', text: ack });
                writeNdjson(res, { t: 'done' });
                res.end();
                emitLog('B', {
                  heard: held.text,
                  decision: { forward: false, text: '', btwId: started.btwId },
                  forward: false,
                  reading,
                });
                call.history.push({ userSaid: held.text, spoken: ack, tag: 'B', outcome: 'lookup', ts: t0 });
                call.exchangeCount += 1;
                await rotateIfNeeded(call);
                return;
              }
            }
            const ro = held.readOnly || held.btw ? { readOnly: true as const } : {};
            writeNdjson(res, {
              t: 'decision',
              forward: true,
              text: held.text,
              ...(reading ? { reading } : {}),
              ...ro,
            });
            writeNdjson(res, { t: 'done' });
            res.end();
            emitLog(held.readOnly || held.btw ? 'Q' : 'F', {
              heard: held.text,
              decision: { forward: true, text: held.text, ...(reading ? { reading } : {}), ...ro },
              forward: true,
              reading,
            });
            call.history.push({
              userSaid: held.text,
              spoken: '',
              tag: held.readOnly || held.btw ? 'Q' : 'F',
              outcome: 'handed',
              ts: t0,
            });
            call.exchangeCount += 1;
            await rotateIfNeeded(call);
            return;
          }
          if (reply === 'no') {
            call.pendingConfirm = null;
            writeNdjson(res, { t: 'decision', forward: false, text: '' });
            writeNdjson(res, { t: 'say', text: 'Dropped.' });
            writeNdjson(res, { t: 'done' });
            res.end();
            emitLog('N', {
              heard,
              decision: { forward: false, text: '' },
              forward: false,
            });
            call.history.push({ userSaid: heard, spoken: 'Dropped.', tag: 'N', outcome: 'not_sent', ts: t0 });
            call.exchangeCount += 1;
            await rotateIfNeeded(call);
            return;
          }
          call.pendingConfirm = null;
        }

        const pendingSendRaw = body.pendingSend;
        const pendingSend = pendingSendRaw === true || pendingSendRaw === 1
          || pendingSendRaw === '1' || pendingSendRaw === 'true';
        const guardRaw = body.guard;
        const guarded = guardRaw === true || guardRaw === 1
          || guardRaw === '1' || guardRaw === 'true';
        if (pendingSend && kind === 'utterance' && isScratchThat(heard)) {
          writeNdjson(res, { t: 'decision', forward: false, text: '', cancelSend: true });
          writeNdjson(res, { t: 'say', text: 'Cancelled.' });
          writeNdjson(res, { t: 'done' });
          res.end();
          emitLog('N', {
            heard,
            decision: { forward: false, cancelSend: true },
            forward: false,
          });
          for (let i = call.history.length - 1; i >= 0; i--) {
            if (call.history[i]!.outcome === 'handed') {
              call.history[i]!.outcome = 'not_sent';
              break;
            }
          }
          call.history.push({ userSaid: heard, spoken: 'Cancelled.', tag: 'N' });
          call.exchangeCount += 1;
          await rotateIfNeeded(call);
          return;
        }

        const trailingHold = !isFlush && kind === 'utterance' && isTrailingHold(heard);
        if (!isFlush && (hold || trailingHold) && kind === 'utterance') {
          writeNdjson(res, { t: 'decision', forward: false, text: '', wait: true });
          writeNdjson(res, { t: 'done' });
          res.end();
          emitLog('hold', { heard, decision: { forward: false, wait: true }, forward: false });
          return;
        }
        const live = deps.getLiveStatus?.(call.conversationId);
        let agentStatus: FrontTurnInput['agentStatus'] = live?.status ?? 'none';
        let agentAgeSec = live?.ageSec;
        if (!live) {
          for (let i = events.length - 1; i >= 0; i--) {
            const e = events[i]!;
            if (e.type === 'status') {
              agentStatus = agentStatusFromLive(
                (e.payload as { status?: AgentStatus }).status,
              );
              agentAgeSec = Math.max(0, Math.round((now() - e.ts) / 1000));
              break;
            }
          }
        }

        const brief = kind === 'hello' ? helloBrief(events, live?.status, now(), call.heardTs) : null;
        let digest: string;
        if (kind === 'btw') {
          digest = stripDigestTags(redactAll(clipTail(btwAnswer ?? '', 1200)));
        } else if (kind === 'hello' && !brief) {
          digest = '(none)';
        } else {
          const since = reportSince ?? (call.lastReportTs == null
            ? events.slice(-60)
            : events.filter((e) => e.ts > call.lastReportTs!));
          let digestWindow = kind === 'progress' && progressFresh ? progressFresh : since;
          if (kind === 'utterance' && call.lastReportTs != null) {
            let lastAgent: (typeof events)[number] | undefined;
            for (let i = events.length - 1; i >= 0; i--) {
              const e = events[i]!;
              if (e.type === 'message' && (e.payload as { final?: boolean }).final !== false) {
                lastAgent = e;
                break;
              }
            }
            if (lastAgent && lastAgent.ts <= call.lastReportTs && !since.includes(lastAgent)) {
              // Include all message chunks from the same turn, not just the
              // finalizer. Adapters that emit { chunk: '', final: true } as a
              // bare turn-terminator (Antigravity ACP, print-mode) store the
              // actual prose in earlier final:false chunk events. Walk back from
              // lastAgent through its session to the preceding prompt boundary
              // and collect every message event in that turn.
              const turnSessionId = lastAgent.sessionId;
              let turnStart = 0;
              for (let i = events.length - 1; i >= 0; i--) {
                const e = events[i]!;
                if (e.ts > lastAgent.ts) continue;
                if (e.sessionId === turnSessionId && e.type === 'prompt') {
                  turnStart = e.ts;
                  break;
                }
              }
              const turnChunks = events.filter(
                (e) =>
                  e.sessionId === turnSessionId
                  && e.type === 'message'
                  && e.ts >= turnStart
                  && e.ts <= lastAgent!.ts
                  && !since.includes(e),
              );
              digestWindow = turnChunks.length > 1
                ? [...turnChunks, ...since]
                : [lastAgent, ...since];
            }
          }
          digest = digestEvents(
            digestWindow,
            kind,
            now(),
            {
              ...(earlierAfter != null ? { earlierAfter } : {}),
              ...(call.heardTs != null && body.replay !== true ? { heardTs: call.heardTs } : {}),
              ...(kind === 'report' && call.toldTs != null && body.replay !== true ? { toldTs: call.toldTs } : {}),
            },
          );
        }
        const facts = factsPromise ? await factsPromise : '';
        if (facts) {
          digest = `${digest === '(none)' ? '' : digest}\n${facts}`.trim();
        }
        digestLen = digest.length;

        const context = callContextLine(project?.name, conv?.title);
        const lastRequest = kind === 'utterance'
          ? buildLastRequest({ priorConfirm, history: call.history, events, pendingSend })
          : undefined;
        const input: FrontTurnInput = {
          utterance: heard,
          kind,
          digest,
          agentStatus,
          ...(agentAgeSec != null ? { agentAgeSec } : {}),
          ...(isFlush ? { flush: true } : {}),
          ...(brief ? { brief } : {}),
          ...(kind === 'btw' && btwQuestion ? { question: btwQuestion } : {}),
          ...(context ? { context } : {}),
          ...(lastRequest ? { lastRequest } : {}),
        };

        let spoken = '';
        let decisionSent = false;
        let answered = false;
        let rawReading: string | undefined;
        let readOnly = false;
        let isBtw = false;
        let startedBtwId: string | undefined;
        let decidedReading: string | undefined;
        let confirmHeld = false;
        let suppressSay = false;
        let tagMiss = 0;
        const omitReading = project?.kind === 'isolated'
          || Boolean(getSuperByConversationId(db, call.conversationId));
        const mapDecision = (decision: FrontDecision): FrontDecision =>
          isFlush && decision === 'wait' ? 'none' : decision;
        const emitDecision = (decision: FrontDecision, forceConfirm = false): void => {
          if (decisionSent) return;
          decisionSent = true;
          const mapped = mapDecision(decision);
          if (mapped === 'ignore') {
            // Noise is not an answer to "Send it?": keep the question open.
            call.pendingConfirm = priorConfirm;
            writeNdjson(res, { t: 'decision', forward: false, text: '', ignored: true });
            return;
          }
          const wait = mapped === 'wait';
          answered = mapped === 'none';
          const forward = mapped === 'forward' && Boolean(heard);
          decidedReading = readingForDecision({
            raw: rawReading,
            forward,
            heard,
            omit: omitReading,
            lastVoiceSpoken: call.history[call.history.length - 1]?.spoken,
          });
          const low = shouldConfirm({
            enabled: confirmEnabled,
            heard,
            reading: decidedReading,
            stats: sttStats,
          });
          if (forward && (guarded || low || forceConfirm)) {
            const ro = readOnly ? { readOnly: true as const } : {};
            const btwFlag = isBtw ? { btw: true as const } : {};
            call.pendingConfirm = {
              text: heard,
              ...(decidedReading ? { reading: decidedReading } : {}),
              ...ro,
              ...btwFlag,
            };
            confirmHeld = true;
            suppressSay = true;
            writeNdjson(res, {
              t: 'decision',
              forward: false,
              confirm: true,
              text: heard,
              ...(decidedReading ? { reading: decidedReading } : {}),
              ...ro,
            });
            const name = voiceCallName(conv?.title ?? '');
            const say = guarded && low
              ? confirmPromptSay(heard, 200, name)
              : guarded
                ? guardPromptSay(name)
                : confirmPromptSay(heard);
            spoken = say;
            writeNdjson(res, { t: 'say', text: say });
            return;
          }
          if (forward && isBtw) {
            const started = tryStartBtw(decidedReading ?? heard);
            if (started.ok) {
              startedBtwId = started.btwId;
              writeNdjson(res, {
                t: 'decision',
                forward: false,
                text: '',
                btwId: started.btwId,
              });
              return;
            }
            // BTW unavailable or failed to start: fall back seamlessly to Q (read-only forward).
            readOnly = true;
          }
          const ro = forward && readOnly ? { readOnly: true as const } : {};
          writeNdjson(res, {
            t: 'decision',
            forward,
            text: forward ? heard : '',
            ...(wait ? { wait: true as const } : {}),
            ...(decidedReading ? { reading: decidedReading } : {}),
            ...ro,
          });
        };
        // Marked on the first spoken sentence, not at the end: a turn that dies
        // halfway (error, barge-in, restart) must not be read again.
        const readsReply = kind === 'report' || brief === 'question' || brief === 'finished';
        const say = (sentence: string): void => {
          spoken += (spoken ? ' ' : '') + sentence;
          writeNdjson(res, { t: 'say', text: sentence });
          const newest = events[events.length - 1]?.ts;
          if (newest == null) return;
          if (readsReply) markHeard(call, newest);
          else if (kind === 'progress' || (kind === 'utterance' && answered)) call.toldTs = newest;
        };
        const runFront = async (turnInput: FrontTurnInput) => {
          rawReading = undefined;
          readOnly = false;
          isBtw = false;
          const parser = createFrontParser({
            allowIgnore: kind === 'utterance',
            requireTag: kind === 'utterance',
          });
          for await (const chunk of call.backend.streamReply(turnInput, ac.signal)) {
            if (ac.signal.aborted) return undefined;
            frontRaw += chunk;
            const { decision, say: sentences, reading, readOnly: chunkRo, btw: chunkBtw } = parser.push(chunk);
            if (reading) rawReading = reading;
            if (chunkRo) readOnly = true;
            if (chunkBtw) isBtw = true;
            if (decision) emitDecision(decision);
            if (decision === 'wait' || decision === 'ignore' || suppressSay) continue;
            for (const sentence of sentences) {
              if (sentence.trim()) say(sentence);
            }
          }
          if (ac.signal.aborted) return undefined;
          return parser.flush();
        };
        let flushed: ReturnType<ReturnType<typeof createFrontParser>['flush']> | undefined;
        const frontStarted = now();
        try {
          await warmIfCold(call, ac.signal);
          flushed = await runFront(input);
        } catch (err) {
          frontMs = now() - frontStarted;
          if (!ac.signal.aborted) {
            writeNdjson(res, { t: 'error', message: err instanceof Error ? err.message : String(err) });
            res.end();
            return;
          }
        }
        if (ac.signal.aborted || !flushed) {
          if (!res.writableEnded) res.end();
          return;
        }
        if (flushed.untagged) tagMiss += 1;
        if (kind === 'utterance' && flushed.untagged && !ac.signal.aborted) {
          frontRaw += '\n[retag]\n';
          try {
            const retry = await runFront({ ...input, retag: true });
            if (ac.signal.aborted || !retry) {
              if (!res.writableEnded) res.end();
              return;
            }
            flushed = retry;
            if (flushed.untagged) tagMiss += 1;
          } catch {
            if (ac.signal.aborted) {
              if (!res.writableEnded) res.end();
              return;
            }
            // Retry failed: fall through to ask the operator below.
          }
        }
        frontMs = now() - frontStarted;
        if (ac.signal.aborted) {
          if (!res.writableEnded) res.end();
          return;
        }
        const askOperator = kind === 'utterance' && Boolean(flushed.untagged);
        if (!askOperator) {
          if (flushed.reading) rawReading = flushed.reading;
          if (flushed.readOnly) readOnly = true;
          if (flushed.btw) isBtw = true;
        }
        const mappedDecision = askOperator ? 'forward' : mapDecision(flushed.decision);
        emitDecision(mappedDecision, askOperator);
        if (!suppressSay) {
          for (const sentence of flushed.say) {
            if (sentence.trim()) say(sentence);
          }
        }
        // A model sometimes answers HELLO with a bare tag; silence sounds like a dead line.
        if (kind === 'hello' && !spoken) {
          spoken = 'Go ahead.';
          writeNdjson(res, { t: 'say', text: spoken });
        }
        writeNdjson(res, { t: 'done' });
        res.end();

        const wait = mappedDecision === 'wait' && !confirmHeld;
        const ignored = mappedDecision === 'ignore';
        const forward = mappedDecision === 'forward' && Boolean(heard) && !confirmHeld && !startedBtwId;
        const tag: JournalTag = confirmHeld
          ? 'confirm'
          : startedBtwId ? 'B' : forward && readOnly ? 'Q' : mappedDecision === 'forward' ? 'F' : mappedDecision === 'wait' ? 'W' : ignored ? 'X' : 'N';
        emitLog(tag, {
          heard: heard || btwQuestion,
          decision: {
            forward,
            text: confirmHeld ? heard : (forward ? heard : ''),
            ...(wait ? { wait: true as const } : {}),
            ...(ignored ? { ignored: true as const } : {}),
            ...(confirmHeld ? { confirm: true } : {}),
            ...(decidedReading ? { reading: decidedReading } : {}),
            ...(forward && readOnly ? { readOnly: true as const } : {}),
            ...(startedBtwId ? { btwId: startedBtwId } : {}),
          },
          forward,
          reading: decidedReading,
          ...(tagMiss > 0 ? { tagMiss } : {}),
        });
        if (!wait && !confirmHeld && !ignored) {
          const historyTag: 'F' | 'Q' | 'B' | 'N' =
            startedBtwId ? 'B' : forward && readOnly ? 'Q' : forward ? 'F' : 'N';
          const outcome = kind === 'utterance'
            ? (startedBtwId ? 'lookup' : forward ? 'handed' : 'not_sent')
            : undefined;
          call.history.push({
            userSaid: heard || btwQuestion || kind,
            spoken: flushed.text || spoken,
            tag: historyTag,
            ...(outcome ? { outcome, ts: t0 } : {}),
          });
          call.exchangeCount += 1;
        }
        if (kind === 'report' || kind === 'hello') {
          const last = events[events.length - 1];
          // A silent report means the earlier update already covered the reply.
          if (kind === 'report' && !spoken && call.toldTs != null && last && last.ts <= call.toldTs) markHeard(call, last.ts);
          call.lastReportTs = Math.max(call.lastReportTs ?? 0, last?.ts ?? now());
          call.lastProgressTs = Math.max(call.lastProgressTs, call.lastReportTs);
        }
        await rotateIfNeeded(call);
      } finally {
        res.off('close', onDisconnect);
        req.off('aborted', onDisconnect);
        res.off('close', markDisconnected);
        req.off('aborted', markDisconnected);
        if (call.turnAbort === ac) call.turnAbort = null;
        if (file?.path) {
          try { rmSync(file.path, { force: true }); } catch { /* best-effort */ }
        }
      }
    };

    const queued = call.turnChain.then(run, run);
    call.turnChain = queued.then(() => undefined, () => undefined);
    await queued;
  });

  // Same notes as the client-side decideCallSend (web voiceCall/sendDecision.ts).
  app.post('/voice-call/:callId/send', (req: Request, res: Response) => {
    if (rejectBearer(req, res)) return;
    const call = requireCall(req, res);
    if (!call) return;
    const body = (req.body ?? {}) as { text?: unknown; readOnly?: unknown };
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) { res.status(400).json({ error: 'text required' }); return; }
    if (!deps.sendToConversation) { res.status(503).json({ error: 'send unavailable' }); return; }
    call.lastActivity = now();
    armIdle(call);
    if (pendingApprovals(listEventsForConversation(deps.getDb(), call.conversationId)).length) {
      res.json({ forwarded: false, note: "It's waiting for your approval on screen." });
      return;
    }
    const r = deps.sendToConversation(call.conversationId, text, body.readOnly === true ? 'readonly' : true);
    if (r.delivered === 'dropped') {
      res.json({ forwarded: false, note: 'Pick an agent in the app first.' });
      return;
    }
    res.json(r.queued
      ? { forwarded: true, queued: true, note: "I'll pass it on when it finishes." }
      : { forwarded: true });
  });

  // The browser speaks short replies itself, without a turn; this records them as read.
  app.post('/voice-call/:callId/heard', (req: Request, res: Response) => {
    if (rejectBearer(req, res)) return;
    const call = requireCall(req, res);
    if (!call) return;
    const ts = (req.body as { ts?: unknown } | undefined)?.ts;
    if (typeof ts !== 'number' || !Number.isFinite(ts)) { res.status(400).json({ error: 'ts required' }); return; }
    markHeard(call, Math.min(ts, now()));
    res.status(204).end();
  });

  app.post('/voice-call/:callId/end', async (req: Request, res: Response) => {
    if (rejectBearer(req, res)) return;
    const call = requireCall(req, res);
    if (!call) return;
    await endCall(call);
    res.status(204).end();
  });
}
