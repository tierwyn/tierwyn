import { describe, expect, it } from 'vitest';
import {
  MCP_ENV_FALLBACK_RE,
  MCP_LIVE_STATUS_ADAPTERS,
  MCP_NATIVE_WRITABLE_AGENTS,
  nativeWriteSupports,
  validateMcpServerInput,
} from './mcp.js';

describe('MCP_NATIVE_WRITABLE_AGENTS & nativeWriteSupports', () => {
  it('supports kimi for stdio, http, and sse', () => {
    expect(MCP_NATIVE_WRITABLE_AGENTS.has('kimi')).toBe(true);
    expect(nativeWriteSupports('kimi', 'stdio')).toBe(true);
    expect(nativeWriteSupports('kimi', 'http')).toBe(true);
    expect(nativeWriteSupports('kimi', 'sse')).toBe(true);
  });
});

describe('MCP_LIVE_STATUS_ADAPTERS', () => {
  it('lists exactly the adapters with a live MCP status query', () => {
    // Drives the web chip's live-status gate; mcpControl stays claude-code only.
    expect([...MCP_LIVE_STATUS_ADAPTERS]).toEqual(['claude-code', 'codex', 'kiro']);
  });
});

describe('MCP_ENV_FALLBACK_RE (C11)', () => {
  it('accepts TIERWYN_MCP_*', () => {
    expect(MCP_ENV_FALLBACK_RE.test('TIERWYN_MCP_TOKEN')).toBe(true);
    expect(MCP_ENV_FALLBACK_RE.test('OTHER_MCP_TOKEN')).toBe(false);
    expect(MCP_ENV_FALLBACK_RE.test('TIERWYN_MCPV_0')).toBe(false);
    expect(MCP_ENV_FALLBACK_RE.test('NOPE')).toBe(false);
  });

  it('validateMcpServerInput checks the prefix', () => {
    expect(
      validateMcpServerInput({
        id: 'a',
        transport: 'stdio',
        command: 'x',
        env: [{ key: 'K', secret: true, envFallback: 'TIERWYN_MCP_K' }],
      }).ok,
    ).toBe(true);
    expect(
      validateMcpServerInput({
        id: 'a',
        transport: 'stdio',
        command: 'x',
        env: [{ key: 'K', secret: true, envFallback: 'OTHER_MCP_K' }],
      }).ok,
    ).toBe(false);
    expect(
      validateMcpServerInput({
        id: 'a',
        transport: 'stdio',
        command: 'x',
        env: [{ key: 'K', secret: true, envFallback: 'NOPE' }],
      }).ok,
    ).toBe(false);
  });
});
