/** Join a held prefix and the next heard phrase with a single space. */
export function joinHeldPrefix(prefix: string, next: string): string {
  const p = prefix.trim();
  const n = next.trim();
  if (!p) return n;
  if (!n) return p;
  return `${p} ${n}`;
}
