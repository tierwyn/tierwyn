import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ContextUsageRows } from './UsagePanel.js';

describe('ContextUsageRows', () => {
  it('renders one row per category with its name and formatted token count', () => {
    const html = renderToStaticMarkup(
      <ContextUsageRows categories={[
        { name: 'Messages', tokens: 48_000 },
        { name: 'System prompt', tokens: 12_500 },
      ]} />,
    );
    expect(html.match(/class="usage-row"/g)).toHaveLength(2);
    expect(html).toContain('>Messages<');
    expect(html).toContain('>48.0k<');
    expect(html).toContain('>System prompt<');
    expect(html).toContain('>12.5k<');
    expect(html).not.toContain('autocompact window');
  });

  it('splits in-context rows from remaining/deferred behind tabs, in-context first', () => {
    const html = renderToStaticMarkup(
      <ContextUsageRows
        categories={[
          { name: 'Free space', tokens: 219_100, kind: 'free' },
          { name: 'Messages', tokens: 109_800, kind: 'used' },
          { name: 'System tools (deferred)', tokens: 22_100, kind: 'deferred' },
        ]}
        window={400_000}
        headerWindow={1_000_000}
      />,
    );
    expect(html.match(/role="tab"/g)).toHaveLength(2);
    expect(html).toContain('>Messages<');
    expect(html).not.toContain('>Free space<');
    expect(html).not.toContain('System tools (deferred)');
  });
});
