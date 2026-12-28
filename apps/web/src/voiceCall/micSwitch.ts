/** Move an open call to another microphone. On Android Chrome the call audio follows the mic,
 *  so this is the speaker / Bluetooth switch. An empty `deviceId` means the default mic. */
export async function switchMic(
  old: MediaStream,
  deviceId: string,
  audio: MediaTrackConstraints,
  open: (c: MediaStreamConstraints) => Promise<MediaStream>,
  retryMs = 700,
): Promise<{ stream: MediaStream; failed: boolean }> {
  // Release first: while the old mic is open Android keeps its audio route.
  old.getTracks().forEach((t) => t.stop());
  if (!deviceId) return { stream: await open({ audio }), failed: false };
  const chosen = () => open({ audio: { ...audio, deviceId: { exact: deviceId } } });
  try {
    return { stream: await chosen(), failed: false };
  } catch { /* A headset can still be connecting: one more try. */ }
  await new Promise((r) => setTimeout(r, retryMs));
  try {
    return { stream: await chosen(), failed: false };
  } catch {
    return { stream: await open({ audio }), failed: true };
  }
}

/** Which mic to reopen after the device list changed: an id, '' for the default, null to leave it. */
export function micToReopen(o: {
  /** Last mic the operator picked ('' = never picked). */
  wanted: string;
  current: string;
  /** The open track has ended. */
  dead: boolean;
  before: string[];
  now: string[];
}): string | null {
  const appeared = Boolean(o.wanted) && o.now.includes(o.wanted) && !o.before.includes(o.wanted);
  if (appeared && o.current !== o.wanted) return o.wanted;
  const unplugged = o.before.includes(o.current) && !o.now.includes(o.current);
  if (o.dead || unplugged) return o.now.includes(o.wanted) ? o.wanted : '';
  return null;
}

/** Spots a mic that is open but delivers only digital silence. Real rooms are never exactly zero.
 *  Reports `lost` once per silent stretch and `back` when sound returns after it. */
export function createSilenceWatch(limitMs = 3000) {
  let since: number | null = null;
  let lost = false;
  return (t: number, rms: number): 'lost' | 'back' | null => {
    if (rms > 0) {
      since = null;
      if (!lost) return null;
      lost = false;
      return 'back';
    }
    since ??= t;
    if (lost || t - since < limitMs) return null;
    lost = true;
    return 'lost';
  };
}
