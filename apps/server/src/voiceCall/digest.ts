import { basename } from 'path';
import type { TranscriptEvent } from '@tierwyn/shared';
import { redactAll } from '../secrets/redactAll.js';

const CAP = 3200;
const TOOL_CAP = 8;
const FILE_CAP = 10;
const TOOL_TARGET = 60;
const MSG_TAIL = 1200;
const REPORT_HEAD = 1000;
const REPORT_TAIL = 1800;
const PROMPT_CLIP = 200;

export type DigestKind = 'utterance' | 'report' | 'hello' | 'progress';

export type HelloBrief = 'approval' | 'running' | 'question' | 'finished' | null;

const HELLO_QUESTION_MAX_AGE_MS = 30 * 60_000;
const HELLO_FINISHED_MAX_AGE_MS = 10 * 60_000;
const PROGRESS_MESSAGE_MIN_CHARS = 80;
const PROGRESS_FILES_MIN_COUNT = 3;

/**
 * Pure rule picking at most one notable item for the call-start HELLO greeting.
 * Priority: pending approval → live running → recent unanswered question (≤30 min)
 * → recent finished turn with no operator reply (≤10 min) → null (plain greeting).
 * A question or result at or before `heardTs` was already read aloud and is skipped.
 */
export function helloBrief(
  events: TranscriptEvent[],
  liveStatus: string | undefined,
  now = Date.now(),
  heardTs: number | null = null,
): HelloBrief {
  const unresolved = new Map<string, number>();
  let lastPromptIdx = -1;
  let currentMsg = '';
  let lastFinalMsg = '';
  let lastFinalMsgTs = 0;
  let lastFinalMsgIdx = -1;
  let lastTerminalTs = 0;
  let lastTerminalIdx = -1;
  let newsTs = 0;

  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.type === 'interaction_resolved') {
      const id = String((e.payload as { requestId?: string }).requestId ?? '');
      if (id) unresolved.delete(id);
    } else if (e.type === 'interaction_request') {
      const id = String((e.payload as { requestId?: string }).requestId ?? '');
      if (id) unresolved.set(id, e.ts);
    } else if (e.type === 'prompt') {
      lastPromptIdx = i;
      newsTs = 0;
    } else if (e.type === 'error') {
      newsTs = e.ts;
    } else if (e.type === 'message' && e.sender !== 'system') {
      const chunk = String((e.payload as { chunk?: string }).chunk ?? '');
      currentMsg += chunk;
      if ((e.payload as { final?: boolean }).final !== false) {
        lastFinalMsg = currentMsg;
        lastFinalMsgTs = e.ts;
        lastFinalMsgIdx = i;
        newsTs = e.ts;
        currentMsg = '';
      }
    } else if (e.type === 'status') {
      const st = String((e.payload as { status?: string }).status ?? '');
      if (st === 'idle' || st === 'done' || st === 'error') {
        lastTerminalTs = e.ts;
        lastTerminalIdx = i;
      }
    }
  }

  let hasFreshPending = false;
  for (const ts of unresolved.values()) {
    if (liveStatus === 'running' || now - ts <= HELLO_QUESTION_MAX_AGE_MS) {
      hasFreshPending = true;
      break;
    }
  }
  if (hasFreshPending) return 'approval';
  if (liveStatus === 'running') return 'running';
  // The closing status lands after the reply, so judge by the reply; a turn with none is judged by its status.
  if (heardTs != null && (newsTs || lastTerminalTs) <= heardTs) return null;
  if (
    lastFinalMsgIdx > lastPromptIdx
    && now - lastFinalMsgTs <= HELLO_QUESTION_MAX_AGE_MS
    && lastFinalMsg.trim().endsWith('?')
  ) {
    return 'question';
  }
  if (
    lastTerminalIdx > lastPromptIdx
    && now - lastTerminalTs <= HELLO_FINISHED_MAX_AGE_MS
  ) {
    return 'finished';
  }
  return null;
}

/**
 * Pure server-side gate for mid-turn `progress` updates.
 * Returns true only when `fresh` events contain something worth interrupting silence for:
 * - a final assistant message with ≥80 trimmed chars,
 * - an error event,
 * - a helper reaching a terminal state (`completed` / `failed`), or
 * - ≥3 distinct file_change paths.
 */
export function progressWorthy(fresh: TranscriptEvent[]): boolean {
  let currentMsg = '';
  const files = new Set<string>();

  for (const e of fresh) {
    if (e.type === 'error') return true;
    if (e.type === 'helper') {
      const st = String((e.payload as { status?: string }).status ?? '');
      if (st === 'completed' || st === 'failed') return true;
    } else if (e.type === 'file_change') {
      const p = String((e.payload as { path?: string }).path ?? '').trim();
      if (p) {
        files.add(p);
        if (files.size >= PROGRESS_FILES_MIN_COUNT) return true;
      }
    } else if (e.type === 'message' && e.sender !== 'system') {
      const chunk = String((e.payload as { chunk?: string }).chunk ?? '');
      currentMsg += chunk;
      if ((e.payload as { final?: boolean }).final !== false) {
        if (currentMsg.trim().length >= PROGRESS_MESSAGE_MIN_CHARS) return true;
        currentMsg = '';
      }
    }
  }
  return false;
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  return `${t.slice(0, Math.max(0, n - 1)).trimEnd()}…`;
}

/** Keep the end of a string. Over-length values are prefixed with `…`. */
export function clipTail(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  return `…${t.slice(-(Math.max(1, n - 1))).trimStart()}`;
}

/** Report last-message clip: head 600 + `…` + tail 900. */
export function clipReportMessage(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim();
  if (t.length <= REPORT_HEAD + REPORT_TAIL) return t;
  return `${t.slice(0, REPORT_HEAD).trimEnd()}…${t.slice(-REPORT_TAIL).trimStart()}`;
}

export function stripDigestTags(s: string): string {
  return s.replace(/<\/?(?:agent_updates|call_history)>/gi, '');
}

function toolTarget(input: Record<string, unknown>): string {
  const raw = input.command ?? input.file_path ?? input.path ?? input.filePath ?? input.target;
  if (typeof raw === 'string' && raw.trim()) {
    const cmd = raw.trim().split(/\s+/)[0] ?? raw;
    const looksPath = raw.includes('/') || raw.includes('\\');
    return clip(looksPath ? basename(raw) : raw, TOOL_TARGET) || clip(cmd, TOOL_TARGET);
  }
  try {
    return clip(JSON.stringify(input), TOOL_TARGET);
  } catch {
    return '';
  }
}

/**
 * Compact untrusted agent activity for the front-tier user message.
 * Everything is redacted before return.
 */
export function digestEvents(
  events: TranscriptEvent[],
  kind: DigestKind,
  now = Date.now(),
  o?: { earlierAfter?: number; heardTs?: number; toldTs?: number },
): string {
  const lines: string[] = [];
  let status = '';
  let statusTs = 0;
  let pending: { id?: string; toolName?: string; prompt?: string; input?: Record<string, unknown> } | undefined;
  const tools: string[] = [];
  const files: string[] = [];
  let lastError = '';
  let lastMessage = '';
  let lastMessageTs = 0;
  let lastPrompt = '';
  let currentMsg = '';
  const helpers = new Map<string, string>();
  const earlierRaw: string[] = [];
  const earlierAfter = o?.earlierAfter;
  const pushEarlier = (): void => {
    if (earlierAfter == null || !lastMessage.trim() || lastMessageTs <= earlierAfter) return;
    if (earlierRaw[earlierRaw.length - 1] === lastMessage) return;
    earlierRaw.push(lastMessage);
  };

  for (const e of events) {
    if (e.type === 'status') {
      const st = String((e.payload as { status?: string }).status ?? '');
      status = st;
      statusTs = e.ts;
    } else if (e.type === 'interaction_resolved') {
      const id = String((e.payload as { requestId?: string }).requestId ?? '');
      if (id && pending?.id === id) pending = undefined;
    } else if (e.type === 'interaction_request') {
      const p = e.payload as { requestId?: string; toolName?: string; prompt?: string; toolInput?: Record<string, unknown> };
      pending = { id: p.requestId, toolName: p.toolName, prompt: p.prompt, input: p.toolInput };
    } else if (e.type === 'tool_call') {
      const p = e.payload as { name?: string; input?: Record<string, unknown> };
      const name = String(p.name ?? 'tool');
      const target = p.input && typeof p.input === 'object' ? toolTarget(p.input) : '';
      tools.push(target ? `${name} ${target}` : name);
    } else if (e.type === 'file_change') {
      const path = String((e.payload as { path?: string }).path ?? '');
      if (path) {
        const name = basename(path);
        const i = files.indexOf(name);
        if (i >= 0) files.splice(i, 1);
        files.push(name);
      }
    } else if (e.type === 'error') {
      lastError = String((e.payload as { message?: string }).message ?? '');
    } else if (e.type === 'prompt') {
      pushEarlier();
      lastPrompt = String((e.payload as { text?: string }).text ?? '');
    } else if (e.type === 'message' && e.sender !== 'system') {
      const chunk = String((e.payload as { chunk?: string }).chunk ?? '');
      currentMsg += chunk;
      if ((e.payload as { final?: boolean }).final !== false) {
        lastMessage = currentMsg;
        lastMessageTs = e.ts;
        currentMsg = '';
      }
    } else if (e.type === 'helper') {
      const p = e.payload as { taskId?: string; status?: string };
      if (p.taskId) helpers.set(p.taskId, String(p.status ?? ''));
    }
  }
  const alreadyRead = !currentMsg && lastMessage.trim() !== '' && o?.heardTs != null && lastMessageTs <= o.heardTs;
  const told = !alreadyRead && !currentMsg && lastMessage.trim() !== '' && o?.toldTs != null && lastMessageTs <= o.toldTs;
  if (currentMsg) lastMessage = currentMsg;
  if (earlierRaw.length && earlierRaw[earlierRaw.length - 1] === lastMessage) {
    earlierRaw.pop();
  }
  const earlierLines = earlierRaw.slice(-3).map(
    (t) => `earlier reply: ${clip(stripDigestTags(redactAll(t)), 300)}`,
  );
  const helpersRunning = [...helpers.values()].filter((s) => s === 'running').length;

  if (pending) {
    const tool = pending.toolName || 'tool';
    const cmd = pending.input ? toolTarget(pending.input) : '';
    const detail = cmd ? `${tool} \`${clip(cmd, 40)}\`` : tool;
    lines.push(`waiting for operator approval: ${detail}`);
  }
  if (status) {
    const age = statusTs ? Math.max(0, Math.round((now - statusTs) / 1000)) : 0;
    lines.push(`status: ${status}${age ? ` (${age} s ago)` : ''}`);
  }
  if (tools.length) {
    const last = tools.slice(-TOOL_CAP);
    lines.push(`tools: ${last.join(', ')}`);
  }
  if (files.length) {
    lines.push(`files: ${files.slice(-FILE_CAP).join(', ')}`);
  }
  if (lastError) lines.push(`error: ${clip(redactAll(lastError), 200)}`);
  if (helpersRunning) lines.push(`helpers running: ${helpersRunning}`);
  if (lastPrompt.trim()) {
    lines.push(`last operator prompt: ${clip(redactAll(lastPrompt), PROMPT_CLIP)}`);
  }
  if (alreadyRead) lines.push('last message was already read out to the operator');
  if (told) lines.push('you already spoke after the last message arrived');
  // Put metadata lines first, then reserve remaining budget for `last message`
  // so tool lists and prompts can never push the agent's reply out of the cap.
  const meta = stripDigestTags(redactAll(lines.join('\n')));
  const earlierBlock = earlierLines.join('\n');
  const head = [meta, earlierBlock].filter(Boolean).join('\n');
  if (lastMessage.trim()) {
    const redacted = stripDigestTags(redactAll(lastMessage));
    const budget = Math.max(200, CAP - head.length - 16);
    const rawClipped = kind === 'report' ? clipReportMessage(redacted) : clipTail(redacted, MSG_TAIL);
    const clipped = rawClipped.length > budget
      ? (earlierLines.length ? clip(rawClipped, budget) : clipTail(rawClipped, budget))
      : rawClipped;
    const msgLine = `last message: ${clipped}`;
    return head ? `${head}\n${msgLine}` : msgLine;
  }

  return clip(head, CAP);
}
