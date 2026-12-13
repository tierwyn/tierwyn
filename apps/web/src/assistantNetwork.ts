export function parseAssistantNetworkTarget(input: string): { host: string; port: number } | null {
  const raw = input.trim();
  if (!raw) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    try {
      const u = new URL(raw);
      const host = u.hostname;
      if (!host) return null;
      const port = u.port
        ? Number(u.port)
        : u.protocol === 'https:'
          ? 443
          : u.protocol === 'http:'
            ? 80
            : NaN;
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
      return { host, port };
    } catch {
      return null;
    }
  }
  const colon = raw.lastIndexOf(':');
  if (colon <= 0) return null;
  const host = raw.slice(0, colon).trim();
  const port = Number(raw.slice(colon + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

export function formatNetworkTestResult(r: {
  allow: boolean;
  ip?: string;
  rule?: string | number;
  reason?: string;
}): string {
  if (r.allow) {
    const bits = ['Allowed'];
    if (r.ip) bits.push(r.ip);
    if (r.rule !== undefined && r.rule !== '') bits.push(String(r.rule));
    return bits.join(' · ');
  }
  const bits = ['Blocked'];
  if (r.reason) bits.push(r.reason);
  if (r.ip) bits.push(r.ip);
  return bits.join(' · ');
}
