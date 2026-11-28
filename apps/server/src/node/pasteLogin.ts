import { stripVTControlCharacters } from 'node:util';
import { isClaudeAuthUrl } from './claudeAuth.js';

export const AGY_LOGIN_ARGV = ['acp', '--login'];

const URL_CAP = 4096;
const AGY_URL_RE = /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?\S+/;
const AGY_REDIRECT_URI = 'https://antigravity.google/oauth-callback';
const AGY_CLIENT_SUFFIX = '.apps.googleusercontent.com';
const AGY_PASTE_CODE_RE = /^[A-Za-z0-9/._~-]{10,2048}$/;

export function isAgyAuthUrl(url: string): boolean {
  if (typeof url !== 'string' || url.length < 1 || url.length > URL_CAP) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password || parsed.port || parsed.hash !== '') return false;
  if (parsed.hostname !== 'accounts.google.com') return false;
  if (parsed.pathname !== '/o/oauth2/auth') return false;
  // Reject non-canonical raw forms such as explicit :443, bare #, or backslashes.
  if (url !== parsed.origin + parsed.pathname + parsed.search) return false;

  const redirects = parsed.searchParams.getAll('redirect_uri');
  if (redirects.length !== 1 || redirects[0] !== AGY_REDIRECT_URI) return false;

  const responseTypes = parsed.searchParams.getAll('response_type');
  if (responseTypes.length !== 1 || responseTypes[0] !== 'code') return false;

  const methods = parsed.searchParams.getAll('code_challenge_method');
  if (methods.length !== 1 || methods[0] !== 'S256') return false;

  const challenges = parsed.searchParams.getAll('code_challenge');
  if (challenges.length !== 1 || !challenges[0]) return false;

  const states = parsed.searchParams.getAll('state');
  if (states.length !== 1 || !states[0]) return false;

  const clientIds = parsed.searchParams.getAll('client_id');
  if (
    clientIds.length !== 1
    || !clientIds[0]
    || clientIds[0].length <= AGY_CLIENT_SUFFIX.length
    || !clientIds[0].endsWith(AGY_CLIENT_SUFFIX)
  ) {
    return false;
  }

  return true;
}

export function parseAgyAuthUrl(buf: string): string | null {
  const clean = stripVTControlCharacters(buf);
  const match = clean.match(AGY_URL_RE);
  if (!match) return null;
  return isAgyAuthUrl(match[0]) ? match[0] : null;
}

export function normalizeAgyPasteCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  let code = trimmed;
  if (trimmed.startsWith('https://')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return null;
    if (parsed.hostname !== 'antigravity.google' || parsed.pathname !== '/oauth-callback') return null;
    const codes = parsed.searchParams.getAll('code');
    if (codes.length !== 1) return null;
    code = codes[0]!;
  }
  return AGY_PASTE_CODE_RE.test(code) ? code : null;
}

export function isPasteAuthUrl(agentType: string, url: unknown): boolean {
  if (typeof url !== 'string') return false;
  if (agentType === 'claude-code') return isClaudeAuthUrl(url);
  if (agentType === 'antigravity') return isAgyAuthUrl(url);
  return false;
}
