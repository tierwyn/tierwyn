import { describe, expect, it } from 'vitest';
import {
  AGY_LOGIN_ARGV,
  isAgyAuthUrl,
  isPasteAuthUrl,
  normalizeAgyPasteCode,
  parseAgyAuthUrl,
} from './pasteLogin.js';

const VALID_AGY_URL =
  'https://accounts.google.com/o/oauth2/auth'
  + '?access_type=offline'
  + '&client_id=1071006060591-abcdef123456.apps.googleusercontent.com'
  + '&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
  + '&code_challenge_method=S256'
  + '&prompt=consent'
  + '&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback'
  + '&response_type=code'
  + '&scope=openid+email'
  + '&state=state-token-123';

const VALID_CLAUDE_URL =
  'https://claude.com/cai/oauth/authorize?code=true&client_id=c&response_type=code'
  + '&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=x'
  + '&code_challenge=abc&code_challenge_method=S256&state=st';

describe('AGY_LOGIN_ARGV', () => {
  it('is fixed to acp --login', () => {
    expect(AGY_LOGIN_ARGV).toEqual(['acp', '--login']);
  });
});

describe('parseAgyAuthUrl', () => {
  it('extracts the probe URL', () => {
    const banner = [
      'Open this link in a browser to log in with Google:',
      `  \x1b[4m${VALID_AGY_URL}\x1b[0m`,
      'Then paste the authorization code, or the full URL of the page you land on, and press Enter:',
    ].join('\n');
    expect(parseAgyAuthUrl(banner)).toBe(VALID_AGY_URL);
  });

  it('returns null when no valid URL is present', () => {
    expect(parseAgyAuthUrl('Open this link in a browser to log in with Google:\n')).toBeNull();
  });
});

describe('isAgyAuthUrl', () => {
  it('accepts a valid Antigravity Google OAuth URL', () => {
    expect(isAgyAuthUrl(VALID_AGY_URL)).toBe(true);
  });

  it('rejects a wrong host (accounts.google.com.evil)', () => {
    expect(isAgyAuthUrl(VALID_AGY_URL.replace('accounts.google.com', 'accounts.google.com.evil'))).toBe(false);
  });

  it('rejects a second redirect_uri', () => {
    expect(isAgyAuthUrl(`${VALID_AGY_URL}&redirect_uri=https%3A%2F%2Fevil.example%2Fcb`)).toBe(false);
  });

  it('rejects redirect_uri=https://evil/oauth-callback', () => {
    expect(isAgyAuthUrl(
      VALID_AGY_URL.replace(
        'redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback',
        'redirect_uri=https%3A%2F%2Fevil%2Foauth-callback',
      ),
    )).toBe(false);
  });

  it('rejects response_type=token', () => {
    expect(isAgyAuthUrl(VALID_AGY_URL.replace('response_type=code', 'response_type=token'))).toBe(false);
  });

  it('rejects a missing state', () => {
    expect(isAgyAuthUrl(VALID_AGY_URL.replace('&state=state-token-123', ''))).toBe(false);
  });

  it('rejects a #frag', () => {
    expect(isAgyAuthUrl(`${VALID_AGY_URL}#frag`)).toBe(false);
  });

  it('rejects http:', () => {
    expect(isAgyAuthUrl(VALID_AGY_URL.replace('https://', 'http://'))).toBe(false);
  });

  it('rejects :443', () => {
    expect(isAgyAuthUrl(VALID_AGY_URL.replace('accounts.google.com', 'accounts.google.com:443'))).toBe(false);
  });
});

describe('normalizeAgyPasteCode', () => {
  it('accepts a valid raw code unchanged', () => {
    expect(normalizeAgyPasteCode('4/0AVGzR1A_example-code')).toBe('4/0AVGzR1A_example-code');
  });

  it('extracts code from the callback URL', () => {
    expect(
      normalizeAgyPasteCode('https://antigravity.google/oauth-callback?state=s&code=4/0AVGzR1A_example-code'),
    ).toBe('4/0AVGzR1A_example-code');
  });

  it('trims surrounding whitespace on valid input', () => {
    expect(normalizeAgyPasteCode('  4/0AVGzR1A_example-code  ')).toBe('4/0AVGzR1A_example-code');
  });

  it('returns null for a code with a space', () => {
    expect(normalizeAgyPasteCode('abc def')).toBeNull();
  });

  it('returns null for a code with a newline', () => {
    expect(normalizeAgyPasteCode('4/0AV\nrm -rf')).toBeNull();
  });

  it('returns null for a 9-char code', () => {
    expect(normalizeAgyPasteCode('123456789')).toBeNull();
  });

  it('returns null for a callback URL on another host', () => {
    expect(
      normalizeAgyPasteCode('https://evil.example/oauth-callback?code=4/0AVGzR1A_example-code'),
    ).toBeNull();
  });

  it('returns null for a URL with two code params', () => {
    expect(
      normalizeAgyPasteCode('https://antigravity.google/oauth-callback?code=4/0AVGzR1A_first&code=4/0AVGzR1A_second'),
    ).toBeNull();
  });

  it('returns null for a non-string', () => {
    expect(normalizeAgyPasteCode(12345)).toBeNull();
    expect(normalizeAgyPasteCode(null)).toBeNull();
    expect(normalizeAgyPasteCode(undefined)).toBeNull();
  });
});

describe('isPasteAuthUrl', () => {
  it('routes claude-code and antigravity and returns false for cursor', () => {
    expect(isPasteAuthUrl('claude-code', VALID_CLAUDE_URL)).toBe(true);
    expect(isPasteAuthUrl('claude-code', VALID_AGY_URL)).toBe(false);
    expect(isPasteAuthUrl('antigravity', VALID_AGY_URL)).toBe(true);
    expect(isPasteAuthUrl('antigravity', VALID_CLAUDE_URL)).toBe(false);
    expect(isPasteAuthUrl('cursor', VALID_AGY_URL)).toBe(false);
    expect(isPasteAuthUrl('antigravity', 42)).toBe(false);
  });
});
