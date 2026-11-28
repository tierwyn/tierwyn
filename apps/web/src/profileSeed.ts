/** Profile id to seed on conversation open; null = leave the operator's pick alone. */
export function pickSeedProfile(a: {
  userPicked: boolean;
  isRemote: boolean;
  draft?: string | null;
  lastSession?: string;
  fallback?: string;
}): string | null {
  if (a.userPicked) return null;
  if (a.isRemote) return a.lastSession ?? (a.draft?.startsWith('grok-bot:') ? a.draft : '');
  return a.draft ?? a.lastSession ?? a.fallback ?? '';
}
