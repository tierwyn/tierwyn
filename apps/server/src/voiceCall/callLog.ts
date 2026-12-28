/**
 * Content-free journal line + optional 48 h JSONL content log per call.
 */
import { mkdirSync, appendFileSync, readdirSync, statSync, unlinkSync, chmodSync } from 'fs';
import { join } from 'path';
import { redactAll } from '../secrets/redactAll.js';

export const VOICE_CALL_LOG_DIR = 'voice-call-log';
export const VOICE_CALL_LOG_TTL_MS = 48 * 60 * 60 * 1000;

export type JournalTag = 'F' | 'Q' | 'B' | 'N' | 'W' | 'X' | 'hold' | 'dropped' | 'confirm';

export interface JournalFields {
  kind: string;
  durationSec?: number;
  sttModel?: string;
  sttLang?: string;
  sttMs?: number;
  tag: JournalTag;
  frontMs?: number;
  totalMs: number;
  prefixLen?: number;
  vocabLen?: number;
  callId?: string;
  tagMiss?: number;
}

export function formatJournalLine(f: JournalFields): string {
  const dur = f.durationSec != null && Number.isFinite(f.durationSec)
    ? `${Math.round(f.durationSec * 10) / 10}s`
    : '-';
  const stt = f.sttModel
    ? `${f.sttModel}/${f.sttLang ?? '-'}`
    : '-';
  const sttMs = f.sttMs != null ? String(Math.round(f.sttMs)) : '-';
  const frontMs = f.frontMs != null ? String(Math.round(f.frontMs)) : '-';
  const prefixLen = f.prefixLen != null ? String(f.prefixLen) : '0';
  const vocabLen = f.vocabLen != null ? String(f.vocabLen) : '0';
  let line = `[voice-call] turn kind=${f.kind} dur=${dur} stt=${stt} sttMs=${sttMs} tag=${f.tag} frontMs=${frontMs} totalMs=${Math.round(f.totalMs)} prefixLen=${prefixLen} vocabLen=${vocabLen}`;
  if (f.callId) line += ` call=${f.callId.slice(0, 8)}`;
  if (f.tagMiss != null && f.tagMiss > 0) line += ` tagMiss=${f.tagMiss}`;
  return line;
}

export interface ContentLogEntry {
  ts: number;
  kind: string;
  heard?: string;
  prefix?: string;
  durationSec?: number;
  sttMs?: number;
  whisperPrompt?: string;
  frontRaw?: string;
  decision?: unknown;
  reading?: string;
  digestLen?: number;
  forward?: boolean;
  tagMiss?: number;
  mic?: MicStats;
}

type MicNumbers = Record<string, number | boolean>;
export type MicStats = MicNumbers & { onsets?: MicNumbers[] };

const MIC_KEYS = ['clipRms', 'endFloor'];
const ONSET_KEYS = ['rms', 'peak', 'floor', 'threshold', 'tts', 'ttsMs'];

function pickNumbers(v: unknown, keys: string[]): MicNumbers {
  const out: MicNumbers = {};
  if (!v || typeof v !== 'object') return out;
  for (const k of keys) {
    const x = (v as Record<string, unknown>)[k];
    if (typeof x === 'boolean') out[k] = x;
    else if (typeof x === 'number' && Number.isFinite(x)) out[k] = Math.round(x * 1e5) / 1e5;
  }
  return out;
}

/** Client mic measurements: known numeric keys only, so no text can reach the log through here. */
export function parseMicStats(raw: unknown): MicStats | undefined {
  if (typeof raw !== 'string' || raw.length > 4096) return undefined;
  try {
    const v = JSON.parse(raw) as { onsets?: unknown } | null;
    if (!v || typeof v !== 'object') return undefined;
    const onsets = Array.isArray(v.onsets) ? v.onsets.slice(0, 8).map((o) => pickNumbers(o, ONSET_KEYS)) : [];
    return Object.assign(pickNumbers(v, MIC_KEYS), { onsets }) as MicStats;
  } catch {
    return undefined;
  }
}

function redactValue(v: unknown): unknown {
  if (typeof v === 'string') return redactAll(v);
  if (Array.isArray(v)) return v.map(redactValue);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = redactValue(val);
    }
    return out;
  }
  return v;
}

export function redactLogEntry(entry: ContentLogEntry): ContentLogEntry {
  return redactValue(entry) as ContentLogEntry;
}

function safeCallId(callId: string): string | undefined {
  const id = callId.trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return undefined;
  return id;
}

export function voiceCallLogDir(dataDir: string): string {
  return join(dataDir, VOICE_CALL_LOG_DIR);
}

export function appendVoiceCallLog(dataDir: string, callId: string, entry: ContentLogEntry): void {
  const id = safeCallId(callId);
  if (!id) return;
  const dir = voiceCallLogDir(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* best-effort */ }
  const file = join(dir, `${id}.jsonl`);
  const line = `${JSON.stringify(redactLogEntry(entry))}\n`;
  appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* best-effort */ }
}

/** Journal always; JSONL only when debugLog is on. Best-effort. */
export function logVoiceCallTurn(opts: {
  dataDir: string;
  callId: string;
  debugLog: boolean;
  journal: JournalFields;
  content: ContentLogEntry;
}): void {
  console.log(formatJournalLine(opts.journal));
  if (opts.debugLog) appendVoiceCallLog(opts.dataDir, opts.callId, opts.content);
}

/** Delete JSONL files older than ttl. Returns the number removed. */
export function sweepVoiceCallLogs(
  dataDir: string,
  now = Date.now(),
  ttlMs = VOICE_CALL_LOG_TTL_MS,
): number {
  const dir = voiceCallLogDir(dataDir);
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  const cutoff = now - ttlMs;
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const path = join(dir, name);
    try {
      const st = statSync(path);
      if (st.mtimeMs < cutoff) {
        unlinkSync(path);
        removed += 1;
      }
    } catch { /* skip */ }
  }
  return removed;
}
