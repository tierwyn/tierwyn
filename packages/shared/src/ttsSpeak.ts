/**
 * Shared TTS speak helpers — used by the web client and the server speak-record
 * pipeline so code as-is / summarize-fallback notices stay identical.
 */

/** Friendly language label from a file extension (for code as-is notices). */
const LANG_LABELS: Record<string, string> = {
  ts: 'TypeScript', tsx: 'TypeScript',
  js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  py: 'Python', rs: 'Rust', go: 'Go', java: 'Java', rb: 'Ruby', php: 'PHP',
  c: 'C', h: 'C', cpp: 'C++', cc: 'C++', cxx: 'C++', hpp: 'C++', cs: 'C#',
  swift: 'Swift', kt: 'Kotlin', scala: 'Scala', sh: 'Shell', bash: 'Shell',
  zsh: 'Shell', sql: 'SQL', html: 'HTML', css: 'CSS', scss: 'SCSS', less: 'Less',
  json: 'JSON', yaml: 'YAML', yml: 'YAML', toml: 'TOML', xml: 'XML',
  vue: 'Vue', svelte: 'Svelte', r: 'R', lua: 'Lua', dart: 'Dart',
  md: 'Markdown', txt: 'Text', log: 'Log', diff: 'Diff', patch: 'Patch',
};

export function languageLabel(extOrLang: string): string {
  const key = extOrLang.trim().toLowerCase();
  if (!key) return 'Code';
  return LANG_LABELS[key] ?? key.toUpperCase();
}

/** Local short notice for code as-is TTS — never includes source. */
export function codeSpeakNotice(lang: string, lineCount: number): string {
  const label = languageLabel(lang);
  const lines = lineCount === 1 ? '1 line' : `${Math.max(0, lineCount)} lines`;
  return `${label} file, ${lines}`;
}

export function countLines(text: string): number {
  if (!text) return 0;
  // Trailing newline does not add an extra empty line for speech purposes.
  return text.replace(/\n$/, '').split('\n').length;
}

/**
 * Strip markdown so TTS reads conversational prose.
 * Only fenced code and GFM tables are skipped (spoken notice); lists, headings,
 * quotes, and other prose markdown stay — markers removed, content kept.
 */
export function speakable(md: string): string {
  let text = md;

  // ponytail: announce skip + fence info-string language; never read the source aloud.
  text = text.replace(/```([^\n`]*)\n?[\s\S]*?```/g, (_m, info: string) => {
    const lang = String(info).trim().split(/\s+/)[0]?.replace(/[^a-zA-Z0-9_+#-]/g, '') ?? '';
    return lang ? ` (${lang} code block skipped) ` : ' (code block skipped) ';
  });

  // Unwrap math delimiters — keep the expression text; only code/tables are skipped.
  text = text.replace(/\$\$([\s\S]*?)\$\$/g, ' $1 ');
  text = text.replace(/\$([^\$\n]+)\$/g, ' $1 ');

  // ponytail: tool tags must never be read aloud — strip block + contents. The antml: prefix is Claude Code-specific; both forms covered.
  text = text.replace(/<(antml:)?tool_call>[\s\S]*?<\/\1?tool_call>/g, ' ');
  text = text.replace(/<(antml:)?tool_result>[\s\S]*?<\/\1?tool_result>/g, ' ');
  text = text.replace(/<(antml:)?(function_calls|invoke|parameter|param)[^>]*>[\s\S]*?<\/\1?\2>/g, ' ');

  text = text.replace(/^>\s*\[!(NOTE|TIP|WARNING|CAUTION|IMPORTANT|INFO)\][^\n]*$/gim, '');

  text = text.replace(/<!--[\s\S]*?-->/g, ' ');
  text = text.replace(/^---\n[\s\S]*?\n---/m, ' ');

  // ponytail: contiguous GFM pipe-table rows → one skip notice (not silent drop).
  text = text.replace(/(?:^[ \t]*\|.*\|[ \t]*\n?)+/gm, ' (table skipped) \n');

  // Bare URLs → short spoken stand-in; markdown [label](url) keeps the label below.
  text = text.replace(/(?<![\(\[])https?:\/\/[^\s)\]]+/g, ' (link) ');

  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  text = text.replace(/`([^`]*)`/g, '$1');
  text = text.replace(/^#{1,6}\s+/gm, '');
  text = text.replace(/^>\s*/gm, '');
  // Lists / headings / quotes: strip markers only — item text is spoken.
  text = text.replace(/^[\s]*[-*+]\s+/gm, '');
  text = text.replace(/^[\s]*\d+\.\s+/gm, '');
  text = text.replace(/[*_~|]/g, '');
  text = text.replace(/\n{2,}/g, '. ');
  text = text.replace(/\n/g, ' ');
  text = text.replace(/\.{2,}/g, '.');
  text = text.replace(/\s{2,}/g, ' ');

  return spokenFriendly(text);
}

/**
 * Strip non-speakable identifiers (UUIDs, commit hashes, base64/hex blobs,
 * long unpronounceable tokens) and lighten file paths so TTS reads naturally.
 * Plain numbers, versions (v1.2.3), dates (2026-12-22), and short ids (≤6 chars) are kept.
 */
export function spokenFriendly(input: string): string {
  let text = input;

  // 1. Light file-path transform: apps/web/src/components/report.tsx -> components report
  text = text.replace(
    /(?:^|(?<=[\s(\["'`]))(?:\.{0,2}\/|\/)?(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+(?=$|[\s)\]"'`,.;:!?])/g,
    (match) => {
      const parts = match.split('/').filter((p) => p && p !== '.' && p !== '..');
      if (parts.length === 0) return match;
      const last = parts.slice(-2).map((seg, i, arr) => {
        if (i === arr.length - 1) return seg.replace(/\.[A-Za-z0-9]{1,8}$/, '');
        return seg;
      });
      return last.join(' ');
    },
  );

  // 2. UUIDs (8-4-4-4-12 hex)
  text = text.replace(
    /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g,
    ' ',
  );

  // 3. Commit hashes (7+ hex chars containing at least one digit and one hex letter)
  text = text.replace(
    /\b(?:0x)?(?=[0-9a-fA-F]*[a-fA-F])(?=[0-9a-fA-F]*[0-9])[0-9a-fA-F]{7,}\b/g,
    ' ',
  );

  // 4. Base64 / long unpronounceable blobs (20+ chars with digits/symbols, or no vowels, or 24+ non-hyphenated letters)
  text = text.replace(
    /(?:^|(?<=[\s(\["'`]))[A-Za-z0-9+/=_-]{20,}(?=$|[\s)\]"'`,.;:!?])/g,
    (tok) => {
      if (/[0-9+/=_]/.test(tok)) return ' ';
      if (!tok.includes('-') && (!/[aeiouAEIOU]/.test(tok) || tok.length >= 24)) return ' ';
      return tok;
    },
  );

  // 5. Cleanup orphaned brackets/parens, punctuation spacing, and whitespace
  text = text.replace(/\(\s*\)/g, ' ');
  text = text.replace(/\[\s*\]/g, ' ');
  text = text.replace(/\s+([,.;:!?])/g, '$1');
  text = text.replace(/\s{2,}/g, ' ').trim();

  // Drop sentence if nothing speakable (letter or number in any script) remains
  if (!/[\p{L}\p{N}]/u.test(text)) return '';
  return text;
}
