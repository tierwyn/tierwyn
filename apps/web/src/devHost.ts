/**
 * Dev-server bind address. With auth disabled the server must not be reachable
 * from the network: the API cannot tell, because the proxy connects from loopback.
 * Same override as the API's assertAuthBindSafe.
 */
export function devServerHost(env: Record<string, string | undefined>): string {
  const open = env.AUTH_DISABLED === 'true' && env.TIERWYN_ALLOW_AUTH_DISABLED_NONLOCAL !== '1';
  return open ? '127.0.0.1' : '0.0.0.0';
}
