import { profileAvailableOnHost, profileEnabledForHost, type AgentProfile, type ProfileHostUnavailableReason, type RemoteHostView } from '@tierwyn/shared';

export const PROFILE_HOST_UNAVAILABLE_LABELS: Record<ProfileHostUnavailableReason, string> = {
  host_disconnected: 'host offline',
  agent_not_installed: 'not installed on host',
  model_not_on_host: 'model not on host',
  agent_not_remote: 'local only',
  not_selected_for_host: 'not offered on host',
  agent_not_allowed: 'not allowed on host',
  agent_not_logged_in: 'not logged in on host',
};

export function hiddenOnHost(
  profile: AgentProfile,
  host: RemoteHostView | undefined,
): boolean {
  if (!host) return false;
  const avail = profileAvailableOnHost(profile, host);
  return !avail.ok && avail.reason === 'not_selected_for_host';
}

/** Picker list for a chat: hide deselected profiles, keep `keepProfileId` (greyed) so an existing chat does not silently switch agent. Drop hub-disabled host-only rows unless they are explicitly selected for this host. */
export function filterChatProfilesForHost(
  profiles: AgentProfile[],
  host: RemoteHostView | undefined,
  keepProfileId?: string,
): AgentProfile[] {
  return profiles.filter((p) => {
    if (keepProfileId && p.id === keepProfileId) return true;
    const hostOnly = Boolean((p as { hostOnly?: boolean }).hostOnly);
    if (hostOnly && (!host || !profileEnabledForHost(p, host))) return false;
    return !hiddenOnHost(p, host);
  });
}

export function remoteProfileAvailability(
  profiles: AgentProfile[],
  host: RemoteHostView | undefined,
): Record<string, string> {
  if (!host) return {};
  const out: Record<string, string> = {};
  for (const profile of profiles) {
    const avail = profileAvailableOnHost(profile, host);
    if (!avail.ok) out[profile.id] = PROFILE_HOST_UNAVAILABLE_LABELS[avail.reason];
  }
  return out;
}
