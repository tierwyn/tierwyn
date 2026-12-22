import { basename } from 'path';
import type { TranscriptEvent } from '@tierwyn/shared';
import { redactAll } from '../secrets/redactAll.js';
import { isBlankTranscript } from './hallucination.js';

/** Whisper continues a long initial prompt on quiet speech; keep this short. */
export const PROMPT_CAP = 200;
/** Retry unprompted when a clip this long (or longer) yields too few chars/s. */
export const LOW_YIELD_MIN_SEC = 4;
export const LOW_YIELD_CHARS_PER_SEC = 2.5;
/** Retry unprompted when any clip this long has a nearly empty transcript. */
export const NEAR_EMPTY_MIN_SEC = 1;
export const NEAR_EMPTY_MAX_CHARS = 3;

function yieldCharCount(text: string): number {
  return isBlankTranscript(text) ? 0 : text.trim().length;
}

/** True when Whisper likely continued its prompt instead of transcribing. */
export function isLowYieldTranscript(text: string, durationSec: number | undefined): boolean {
  if (durationSec == null || !Number.isFinite(durationSec) || durationSec < NEAR_EMPTY_MIN_SEC) {
    return false;
  }
  const n = yieldCharCount(text);
  if (n < NEAR_EMPTY_MAX_CHARS) return true;
  return durationSec >= LOW_YIELD_MIN_SEC && n < durationSec * LOW_YIELD_CHARS_PER_SEC;
}

export interface WhisperPromptInput {
  vocabulary?: string;
  projectName?: string;
  conversationTitle?: string;
  agentLabels?: string[];
  events?: TranscriptEvent[];
  prefix?: string;
}

function splitVocab(raw: string): string[] {
  return raw.split(/[\n,]+/).map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/** Basenames of path-like words in a shell command; never the command syntax itself. */
function commandPathNames(command: string): string[] {
  return command
    .split(/[\s|&;<>()`'"=]+/)
    .filter((w) => (w.includes('/') || w.includes('\\')) && !w.startsWith('/dev/'))
    .map((w) => basename(w.replace(/\\/g, '/')))
    .filter((n) => /^[\w.-]+$/.test(n) && /[A-Za-z]/.test(n));
}

function toolTargetNames(input: Record<string, unknown>): string[] {
  if (typeof input.command === 'string') return commandPathNames(input.command);
  const raw = input.file_path ?? input.path ?? input.filePath ?? input.target;
  if (typeof raw === 'string' && raw.trim()) {
    const looksPath = raw.includes('/') || raw.includes('\\');
    return [looksPath ? basename(raw) : (raw.trim().split(/\s+/)[0] ?? '')];
  }
  return [];
}

export function extractIdentifiers(text: string): string[] {
  const found: string[] = [];
  const add = (m: RegExpMatchArray | null) => {
    if (m) found.push(...m);
  };
  add(text.match(/\b[A-Za-z][a-z0-9]*[A-Z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)*\b/g));
  add(text.match(/\b[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+\b/g));
  add(text.match(/\b[A-Za-z][\w]*\.[\w.]+\b/g));
  add(text.match(/\b[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\b/g));

  let atStart = true;
  for (const part of text.split(/(\s+)/)) {
    if (!part || /^\s+$/.test(part)) continue;
    const bare = part.replace(/^[^A-Za-z]+/, '').replace(/[^A-Za-z]+$/, '');
    const ended = /[.!?]["')\]]*$/.test(part);
    if (atStart) {
      atStart = ended;
      continue;
    }
    if (/^[A-Z][a-z]{2,}$/.test(bare)) found.push(bare);
    atStart = ended;
  }
  return found;
}

function lastAgentFinals(events: TranscriptEvent[], n: number): string[] {
  const texts: { ts: number; seq: number; text: string }[] = [];
  let current = '';
  let currentTs = 0;
  let currentSeq = 0;
  for (const e of events) {
    if (e.type !== 'message' || e.sender === 'user') {
      if (current) {
        texts.push({ ts: currentTs, seq: currentSeq, text: current });
        current = '';
      }
      continue;
    }
    const chunk = String((e.payload as { chunk?: string }).chunk ?? '');
    current += chunk;
    currentTs = e.ts;
    currentSeq = e.seq;
    if ((e.payload as { final?: boolean }).final !== false) {
      texts.push({ ts: currentTs, seq: currentSeq, text: current });
      current = '';
    }
  }
  if (current) texts.push({ ts: currentTs, seq: currentSeq, text: current });
  texts.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
  return texts.slice(-n).map((t) => t.text);
}

function lastPromptTexts(events: TranscriptEvent[], n: number): string[] {
  const prompts = events
    .filter((e) => e.type === 'prompt')
    .map((e) => ({
      ts: e.ts,
      seq: e.seq,
      text: String((e.payload as { text?: string }).text ?? ''),
    }))
    .filter((p) => p.text.trim());
  prompts.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
  return prompts.slice(-n).map((p) => p.text);
}

function fileAndToolTokens(events: TranscriptEvent[]): string[] {
  const out: string[] = [];
  for (const e of events) {
    if (e.type === 'tool_call') {
      const input = (e.payload as { input?: Record<string, unknown> }).input;
      if (input && typeof input === 'object') {
        out.push(...toolTargetNames(input).filter(Boolean));
      }
    } else if (e.type === 'file_change') {
      const path = String((e.payload as { path?: string }).path ?? '');
      if (path) out.push(basename(path));
    }
  }
  return out;
}

function joinCapped(parts: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of parts) {
    const t = redactAll(raw).replace(/\s+/g, ' ').trim();
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    const candidate = out.length === 0 ? t : `${out.join(', ')}, ${t}`;
    if (candidate.length > PROMPT_CAP) {
      if (out.length === 0) {
        seen.add(key);
        out.push(t.slice(0, PROMPT_CAP));
      }
      break;
    }
    seen.add(key);
    out.push(t);
  }
  return redactAll(out.join(', '));
}

export function buildWhisperPrompt(input: WhisperPromptInput): string {
  const parts: string[] = [];
  if (input.vocabulary) parts.push(...splitVocab(input.vocabulary));
  if (input.projectName) parts.push(input.projectName);
  if (input.conversationTitle) parts.push(input.conversationTitle);
  parts.push('Tierwyn');
  if (input.agentLabels) parts.push(...input.agentLabels);
  const events = input.events ?? [];
  parts.push(...fileAndToolTokens(events));
  for (const text of [...lastPromptTexts(events, 2), ...lastAgentFinals(events, 2)]) {
    parts.push(...extractIdentifiers(redactAll(text)));
  }
  if (input.prefix) parts.push(input.prefix);
  return joinCapped(parts);
}
