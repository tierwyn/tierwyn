import type { AgentUsageAgentView, TranscriptEvent } from '@tierwyn/shared';
import { gitAsync } from '../git/gitExec.js';
import { redactAll } from '../secrets/redactAll.js';
import { stripDigestTags } from './digest.js';

export const FACTS_CAP = 400;
const DEFAULT_TIMEOUT_MS = 300;
const MAX_LISTED_FILES = 2;
/** Voice-call quota snapshot TTL; a stale entry is still shown this turn while a refresh runs. */
export const USAGE_CACHE_TTL_MS = 60_000;

export interface UsageCache {
  view?: AgentUsageAgentView;
  fetchedAt?: number;
  inFlight?: Promise<void>;
}

export interface FactsInput {
  root: string;
  events: TranscriptEvent[];
  /** Cached snapshot — used immediately, never waited on. Wins over `usage`. */
  usageView?: AgentUsageAgentView;
  usage?: () => Promise<AgentUsageAgentView | undefined>;
  git?: (cwd: string, args: readonly string[]) => Promise<string>;
  timeoutMs?: number;
}

/**
 * Start a background usage probe if the cache is empty or older than USAGE_CACHE_TTL_MS.
 * Never abandons an in-flight fetch; failures leave the previous snapshot in place.
 */
export function kickUsageFetch(
  cache: UsageCache,
  fetch: () => Promise<AgentUsageAgentView | undefined>,
  nowMs: () => number,
): void {
  const t = nowMs();
  const fresh = cache.view != null
    && cache.fetchedAt != null
    && (t - cache.fetchedAt) <= USAGE_CACHE_TTL_MS;
  if (fresh) return;
  if (cache.inFlight) return;
  const run = (async () => {
    try {
      const view = await fetch();
      if (view !== undefined) {
        cache.view = view;
        cache.fetchedAt = nowMs();
      }
    } catch {
      /* leave cache intact */
    }
  })();
  cache.inFlight = run;
  void run.finally(() => {
    if (cache.inFlight === run) cache.inFlight = undefined;
  });
}

/** Tool names of unresolved interaction_request events, newest last. */
export function pendingApprovals(events: TranscriptEvent[]): string[] {
  const unresolved = new Map<string, string>();
  for (const e of events) {
    if (e.type === 'interaction_resolved') {
      const id = String((e.payload as { requestId?: string }).requestId ?? '');
      if (id) unresolved.delete(id);
    } else if (e.type === 'interaction_request') {
      const p = e.payload as { requestId?: string; toolName?: string };
      const id = String(p.requestId ?? '');
      if (!id) continue;
      const tool = String(p.toolName ?? '').trim() || 'tool';
      unresolved.delete(id);
      unresolved.set(id, tool);
    }
  }
  return [...unresolved.values()];
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve) => {
    let settled = false;
    const finish = (val: T | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish(undefined), ms);
    timer.unref?.();
    promise.then(
      (v) => finish(v),
      () => finish(undefined),
    );
  });
}

function parseBranchLine(line: string): string | null {
  const rest = line.slice(3).trim();
  if (!rest) return null;
  if (/^No commits yet on /i.test(rest)) {
    return rest.replace(/^No commits yet on /i, '').trim() || null;
  }
  if (/^HEAD \(no branch\)/i.test(rest)) {
    return 'HEAD (detached)';
  }
  const bracketMatch = rest.match(/\s+\[([^\]]+)\]\s*$/);
  const tracking = bracketMatch?.[1]?.trim();
  const withoutBracket = bracketMatch ? rest.slice(0, bracketMatch.index).trim() : rest;
  const dotIdx = withoutBracket.indexOf('...');
  const branch = (dotIdx >= 0 ? withoutBracket.slice(0, dotIdx) : withoutBracket).trim();
  if (!branch) return null;
  return tracking ? `${branch} (${tracking})` : branch;
}

function formatGitStatus(raw: string): string[] {
  if (!raw.trim()) return [];
  const rawLines = raw.split(/\r?\n/).filter((l) => l.length > 0);
  if (rawLines.length === 0) return [];

  let branch: string | null = null;
  const files: string[] = [];

  for (const line of rawLines) {
    if (line.startsWith('## ') && branch === null) {
      branch = parseBranchLine(line);
    } else if (line.length >= 4) {
      const code = line.slice(0, 2).trim();
      const path = line.slice(3).replace(/[\r\n]+/g, ' ').trim();
      if (path) files.push(code ? `${code} ${path}` : path);
    }
  }

  const out: string[] = [];
  if (branch) out.push(`branch: ${branch}`);
  if (branch !== null || files.length > 0) {
    if (files.length === 0) {
      out.push('changed files: 0');
    } else {
      const shown = files.slice(0, MAX_LISTED_FILES);
      const more = files.length - shown.length;
      const summary = more > 0 ? `${shown.join(', ')}, and ${more} more` : shown.join(', ');
      out.push(`changed files: ${files.length} (${summary})`);
    }
  }
  return out;
}

function formatQuota(view: AgentUsageAgentView | undefined): string | null {
  if (!view || !view.installed || view.error) return null;
  for (const g of view.groups) {
    const parts: string[] = [];
    if (typeof g.fiveHourPct === 'number' && Number.isFinite(g.fiveHourPct)) {
      parts.push(`5h ${Math.round(g.fiveHourPct)}%`);
    }
    if (typeof g.sevenDayPct === 'number' && Number.isFinite(g.sevenDayPct)) {
      parts.push(`7d ${Math.round(g.sevenDayPct)}%`);
    }
    if (typeof g.monthlyPct === 'number' && Number.isFinite(g.monthlyPct)) {
      parts.push(`monthly ${Math.round(g.monthlyPct)}%`);
    }
    if (parts.length > 0) {
      const label = (g.label || view.label || view.agentType).trim();
      return `quota: ${label} ${parts.join(', ')}`;
    }
  }
  return null;
}

/**
 * Collect deterministic server-side facts (branch, git status, quota, pending approvals)
 * for `<agent_updates>`. Time-boxed, redacted, tag-stripped, capped at FACTS_CAP.
 * Never throws; returns '' when nothing is known.
 */
export async function buildFacts(input: FactsInput): Promise<string> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const gitArgs = ['status', '--porcelain=v1', '--branch'] as const;

  const gitPromise = input.root
    ? withTimeout(
        (input.git
          ? input.git(input.root, gitArgs)
          : gitAsync(input.root, gitArgs, { profile: 'background', timeoutMs })
        ).catch(() => undefined),
        timeoutMs,
      )
    : Promise.resolve(undefined);

  const usagePromise = Object.prototype.hasOwnProperty.call(input, 'usageView')
    ? Promise.resolve(input.usageView)
    : input.usage
      ? withTimeout(
          Promise.resolve().then(() => input.usage!()).catch(() => undefined),
          timeoutMs,
        )
      : Promise.resolve(undefined);

  const [gitRes, usageRes] = await Promise.allSettled([gitPromise, usagePromise]);
  const gitRaw = gitRes.status === 'fulfilled' ? gitRes.value : undefined;
  const usageView = usageRes.status === 'fulfilled' ? usageRes.value : undefined;

  const lines: string[] = [];
  if (typeof gitRaw === 'string') {
    lines.push(...formatGitStatus(gitRaw));
  }
  const quotaLine = formatQuota(usageView);
  if (quotaLine) lines.push(quotaLine);

  const approvals = pendingApprovals(input.events);
  if (approvals.length > 0) {
    lines.push(`waiting for approval: ${approvals.join(', ')}`);
  }

  if (lines.length === 0) return '';

  const block = `server facts:\n${lines.join('\n')}`;
  const cleaned = stripDigestTags(redactAll(block));
  if (cleaned.length <= FACTS_CAP) return cleaned;
  return `${cleaned.slice(0, Math.max(0, FACTS_CAP - 1)).trimEnd()}…`;
}
