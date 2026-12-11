/** Shared ingestion/lookup rules. No URL is ever fetched. Ordinary URL paths,
 * query strings and fragments stay case-sensitive and are not discarded. */
export function urlComparisonKey(value: string): string | null {
  const text = value.trim();
  if (!/^https?:\/\//i.test(text) || /[\s\u0000-\u001f\u007f]/.test(text))
    return null;
  try {
    const url = new URL(text);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname)
      return null;
    if (
      url.hostname === 'docs.google.com' &&
      !url.port &&
      !url.username &&
      !url.password
    ) {
      const document = url.pathname.match(
        /^\/(document|spreadsheets|presentation|forms|drawings)\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]+)(?:\/(?:edit|view|preview|copy))?\/?$/,
      );
      if (document) return `google-document:${document[1]}:${document[2]}`;
    }
    return url.href;
  } catch {
    return null;
  }
}

export interface ExtractedUrl {
  raw_url: string;
  comparison_key: string;
  start_offset: number;
  end_offset: number;
  raw_ordinal: number;
}

/** Offsets are UTF-16 code units, matching browser/JavaScript string offsets.
 * Explicit Markdown/autolink destinations retain punctuation; plain prose
 * drops trailing sentence punctuation and unmatched closing delimiters. */
export function extractUrlMentions(text: string): ExtractedUrl[] {
  const result: ExtractedUrl[] = [];
  const ordinals = new Map<string, number>();
  const starts = /https?:\/\//gi;
  let match: RegExpExecArray | null;
  while ((match = starts.exec(text))) {
    const start = match.index;
    let before = start - 1;
    const autolink = text[before] === '<';
    while (before >= 0 && /\s/.test(text[before])) before--;
    const markdown = text[before] === '(' && text[before - 1] === ']';
    const balances: Record<string, number> = { ')': 0, ']': 0, '}': 0 };
    const open: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
    let end = start;
    for (; end < text.length; end++) {
      const char = text[end];
      if (/[\s<>"`]/.test(char)) break;
      if (char === '\\' && /[()\\]/.test(text[end + 1] || '')) {
        end++;
        continue;
      }
      if (open[char]) balances[open[char]]++;
      else if (char in balances) {
        if (balances[char] === 0) break;
        balances[char]--;
      }
    }
    if (!markdown && !autolink) {
      while (end > start && /[.,;:'!]/.test(text[end - 1])) end--;
    }
    const raw = text.slice(start, end);
    const key = urlComparisonKey(raw.replace(/\\([()\\])/g, '$1'));
    if (key) {
      const ordinal = ordinals.get(raw) ?? 0;
      result.push({
        raw_url: raw,
        comparison_key: key,
        start_offset: start,
        end_offset: end,
        raw_ordinal: ordinal,
      });
      ordinals.set(raw, ordinal + 1);
    }
    starts.lastIndex = Math.max(end, start + match[0].length);
  }
  return result;
}
