import { voiceCallName } from '@tierwyn/shared';
import { sliceAndEncodeWav, WAV_SAMPLE_RATE } from './wav.js';
import type { HeldCall } from './heldCalls.js';
import type { SpeechOutcome } from './ttsQueue.js';

const FACT_ORDER: Array<NonNullable<HeldCall['fact']>> = ['approval', 'error', 'answer', 'finished'];

export function nextAnnouncement(rows: HeldCall[]): HeldCall | null {
  const eligible = rows.filter((r) => r.news && r.fact);
  if (eligible.length === 0) return null;
  eligible.sort((a, b) => {
    const oa = FACT_ORDER.indexOf(a.fact!);
    const ob = FACT_ORDER.indexOf(b.fact!);
    if (oa !== ob) return oa - ob;
    return a.news!.at - b.news!.at;
  });
  return eligible[0] ?? null;
}

export function announcementText(
  row: HeldCall,
  others: Array<{ conversationId: string; title: string }>,
  projectName: (conversationId: string) => string | undefined,
): string {
  const name = voiceCallName(row.title);
  const clash = others.some((o) => voiceCallName(o.title).toLowerCase() === name.toLowerCase());
  const project = clash ? projectName(row.conversationId) : undefined;
  const spoken = project ? `${name} in ${project}` : name;
  if (row.fact === 'approval') return `${spoken} needs your approval.`;
  if (row.fact === 'error') return `${spoken} hit an error.`;
  if (row.fact === 'answer') return `${spoken} has an answer for you.`;
  return `${spoken} has an update for you.`;
}

export interface QuietInput {
  synced: boolean;
  speaking: boolean;
  turnInFlight: boolean;
  vadIdle: boolean;
  pttHeld: boolean;
  sendPending: boolean;
  prefix: string;
  confirming: boolean;
  sinceSoundMs: number;
  waitedMs: number;
}

export function canAnnounce(i: QuietInput): boolean {
  if (!i.synced || i.speaking || i.turnInFlight || !i.vadIdle || i.pttHeld
    || i.sendPending || i.prefix || i.confirming) {
    return false;
  }
  if (i.waitedMs >= 60_000) return true;
  return i.sinceSoundMs >= 2000;
}

export function settleAnnouncement(
  rows: HeldCall[],
  conversationId: string,
  at: number,
  r: SpeechOutcome,
): HeldCall[] {
  const i = rows.findIndex((row) => row.conversationId === conversationId);
  if (i < 0) return rows;
  const row = rows[i]!;
  if (!row.news || row.news.at !== at) return rows;
  if (r === 'unheard') return rows;
  if (r === 'played' || row.news.tries >= 1) {
    const next = rows.slice();
    next[i] = { ...row, news: null };
    return next;
  }
  const next = rows.slice();
  next[i] = { ...row, news: { at: row.news.at, tries: row.news.tries + 1 } };
  return next;
}

export function replyGuarded(i: { announcing: boolean; endedAt: number | null; now: number }): boolean {
  if (i.announcing) return true;
  if (i.endedAt == null) return false;
  return i.now - i.endedAt <= 10_000;
}

function writeTone(out: Float32Array, start: number, n: number, hz: number, sr: number, fade: number): void {
  const peak = 0.2;
  for (let i = 0; i < n; i++) {
    let amp = peak;
    if (i < fade) amp *= i / fade;
    const tail = n - 1 - i;
    if (tail < fade) amp *= tail / fade;
    out[start + i] = amp * Math.sin((2 * Math.PI * hz * i) / sr);
  }
}

export function announceChime(): Blob {
  const sr = WAV_SAMPLE_RATE;
  const n = Math.round(sr * 0.12);
  const fade = Math.round(sr * 0.01);
  const samples = new Float32Array(n * 2);
  writeTone(samples, 0, n, 660, sr, fade);
  writeTone(samples, n, n, 880, sr, fade);
  return sliceAndEncodeWav(samples, sr);
}
