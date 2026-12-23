import type { Database } from 'better-sqlite3';
import type { AgentProfile, Project, RemoteHostView } from '@tierwyn/shared';
import {
  MODEL_FALLBACKS_MAX,
  agentSupportsPermissionMode,
  interactionModeRequiresPermissionCapable,
  isolatedAgentAllowed,
  mcpAgentCapability,
  profileAcceptsImages,
  profileAvailableOnHost,
} from '@tierwyn/shared';
import { catalogue } from './catalogue.js';
import { discoverInstalledAgents } from './discovery.js';
import { profileEnabledForProject } from './profileEnabled.js';
import { classifyUsageCard, type UsageCardInput } from './schedules/usageLimitWatcher.js';

export type StartSkipReason =
  | 'disabled'
  | 'missing'
  | 'not_on_host'
  | 'host_disconnected'
  | 'limited'
  | 'permission'
  | 'mcp'
  | 'vision'
  | 'isolated'
  | 'grok_bot'
  | 'duplicate';

export interface StartSkip {
  profileId: string;
  label: string;
  reason: StartSkipReason;
}

export interface SelectStartProfileInput {
  db: Database;
  profileIds: readonly string[];
  project: Project;
  hostView?: RemoteHostView;
  parentInteractionMode?: 'bypass' | 'questions' | 'prompt';
  /** Isolated `allowBypassOnly` escape for permission gating. */
  allowBypassOnly?: boolean;
  /** Role MCP ids; empty/undefined = MCP check skipped. */
  mcpServers?: string[];
  /** True only when this start will send image attachments. */
  needsVision?: boolean;
  grokBotBusy?: boolean;
  grokBotUsable?: boolean;
  /** False when the project does not allow this Grok Bot profile. */
  grokBotAllowed?: (profileId: string) => boolean;
  probeUsageCard?: (agentType: string, model: string) => Promise<UsageCardInput>;
  /** Probe even a one-entry list (auto-resume must know the single candidate's state). */
  alwaysProbeUsage?: boolean;
  /** Override PATH/host install probe. Default: discoverInstalledAgents(db). */
  isAgentInstalled?: (agentType: string) => boolean;
  /** Test seam; production uses 5 s. */
  usageProbeTimeoutMs?: number;
  /** Cap on all probes together (default 10 s); later entries count as available. */
  usageProbeBudgetMs?: number;
}

export type SelectStartProfileResult =
  | { ok: true; profile: AgentProfile; fallbackIndex: number; skipped: StartSkip[]; marker?: string }
  | { ok: false; error: string; skipped: StartSkip[] };

const USAGE_PROBE_MS = 5_000;
const USAGE_BUDGET_MS = 10_000;

export const MARKER_FRAGMENT: Record<StartSkipReason, string> = {
  limited: 'limited',
  disabled: 'disabled',
  missing: 'missing',
  not_on_host: 'not available on this host',
  host_disconnected: 'disconnected',
  permission: 'incompatible with permission mode',
  mcp: 'unable to use the role MCP servers',
  vision: 'unable to read images',
  isolated: 'not isolatable',
  grok_bot: 'unavailable',
  duplicate: 'duplicate',
};

export function startFallbackMarker(
  chosenLabel: string,
  primaryLabel: string,
  reason: StartSkipReason,
): string {
  return `Started on ${chosenLabel} because ${primaryLabel} was ${MARKER_FRAGMENT[reason]}`;
}

export function formatAllUnavailable(skipped: readonly StartSkip[]): string {
  if (skipped.length === 0) return 'All profiles unavailable.';
  return `All profiles unavailable: ${skipped.map((s) => `${s.label} (${s.reason})`).join('; ')}.`;
}

function walkList(ids: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id) continue;
    if (seen.has(id)) {
      console.log(`[start-fallback] skip ${id} duplicate`);
      continue;
    }
    seen.add(id);
    out.push(id);
    if (out.length >= 1 + MODEL_FALLBACKS_MAX) break;
  }
  return out;
}

function hostViewFor(
  project: Project,
  hostView: RemoteHostView | undefined,
): ((hostId: string) => RemoteHostView | undefined) | undefined {
  if (!hostView || !project.remoteHostId) return undefined;
  return (hostId) => (hostId === project.remoteHostId ? hostView : undefined);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

function skip(profileId: string, label: string, reason: StartSkipReason): StartSkip {
  console.log(`[start-fallback] skip ${profileId} ${reason}`);
  return { profileId, label, reason };
}

export async function selectStartProfile(input: SelectStartProfileInput): Promise<SelectStartProfileResult> {
  const list = walkList(input.profileIds);
  const probeUsage = input.alwaysProbeUsage || list.length > 1;
  const probeDeadline = Date.now() + (input.usageProbeBudgetMs ?? USAGE_BUDGET_MS);
  const skipped: StartSkip[] = [];
  const viewFn = hostViewFor(input.project, input.hostView);
  const installedCache = input.isAgentInstalled
    ? undefined
    : new Set(
      discoverInstalledAgents(input.db)
        .filter((d) => d.installed)
        .map((d) => d.agentType),
    );
  const isInstalled = input.isAgentInstalled
    ?? ((agentType: string) => installedCache!.has(agentType));

  const primaryId = list[0];
  const primaryProfile = primaryId ? catalogue.getProfile(primaryId) : undefined;
  const primaryLabel = primaryProfile?.label ?? primaryId ?? '';

  for (let i = 0; i < list.length; i++) {
    const profileId = list[i]!;
    const profile = catalogue.getProfile(profileId);
    const label = profile?.label ?? profileId;

    if (!profile || !profileEnabledForProject(profile, input.project, viewFn)) {
      skipped.push(skip(profileId, label, 'disabled'));
      continue;
    }

    if (input.project.remoteHostId) {
      const avail = profileAvailableOnHost(profile, input.hostView);
      if (!avail.ok) {
        if (avail.reason === 'host_disconnected') {
          skipped.push(skip(profileId, label, 'host_disconnected'));
          return { ok: false, error: 'not available on host', skipped };
        }
        const reason: StartSkipReason = avail.reason === 'agent_not_installed' ? 'missing' : 'not_on_host';
        skipped.push(skip(profileId, label, reason));
        continue;
      }
    } else if (profile.agentType !== 'grok-bot' && !isInstalled(profile.agentType)) {
      skipped.push(skip(profileId, label, 'missing'));
      continue;
    }

    if (input.project.kind === 'isolated' && !isolatedAgentAllowed(profile.agentType)) {
      skipped.push(skip(profileId, label, 'isolated'));
      continue;
    }

    const bypassOk = input.project.kind === 'isolated' && input.allowBypassOnly;
    if (
      !bypassOk
      && interactionModeRequiresPermissionCapable(input.parentInteractionMode)
      && !agentSupportsPermissionMode(profile.agentType)
    ) {
      skipped.push(skip(profileId, label, 'permission'));
      continue;
    }

    if (
      input.mcpServers?.length
      && mcpAgentCapability(profile.agentType).registryInjection === 'unsupported'
    ) {
      skipped.push(skip(profileId, label, 'mcp'));
      continue;
    }

    if (input.needsVision && !profileAcceptsImages(profile)) {
      skipped.push(skip(profileId, label, 'vision'));
      continue;
    }

    if (
      profile.agentType === 'grok-bot'
      && (input.grokBotUsable === false || input.grokBotBusy || input.grokBotAllowed?.(profileId) === false)
    ) {
      skipped.push(skip(profileId, label, 'grok_bot'));
      continue;
    }

    const probeLeft = probeDeadline - Date.now();
    if (probeUsage && input.probeUsageCard && probeLeft > 0) {
      try {
        const card = await withTimeout(
          input.probeUsageCard(profile.agentType, profile.model),
          Math.min(input.usageProbeTimeoutMs ?? USAGE_PROBE_MS, probeLeft),
        );
        if (classifyUsageCard(card).kind === 'limited') {
          skipped.push(skip(profileId, label, 'limited'));
          continue;
        }
      } catch {
        // Throw / timeout = available. Probe text never lands in skips or markers.
      }
    }

    const marker = i > 0
      ? startFallbackMarker(label, primaryLabel, skipped.find((s) => s.profileId === primaryId)?.reason ?? skipped[0]?.reason ?? 'disabled')
      : undefined;
    return { ok: true, profile, fallbackIndex: i, skipped, ...(marker ? { marker } : {}) };
  }

  return { ok: false, error: formatAllUnavailable(skipped), skipped };
}
