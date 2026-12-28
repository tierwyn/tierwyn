/** Move an open call to another microphone. On Android Chrome the call audio follows the mic,
 *  so this is the speaker / Bluetooth switch. */
export async function switchMic(
  old: MediaStream,
  deviceId: string,
  audio: MediaTrackConstraints,
  open: (c: MediaStreamConstraints) => Promise<MediaStream>,
): Promise<{ stream: MediaStream; failed: boolean }> {
  // Release first: while the old mic is open Android keeps its audio route.
  old.getTracks().forEach((t) => t.stop());
  try {
    return { stream: await open({ audio: { ...audio, deviceId: { exact: deviceId } } }), failed: false };
  } catch {
    return { stream: await open({ audio }), failed: true };
  }
}
