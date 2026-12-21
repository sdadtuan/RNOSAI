/**
 * General file-streaming helpers:
 * - Always attach UTF-8 charset to text/* and JSON MIME types so browsers never render Vietnamese mojibake.
 * - Render Markdown (.md / text/markdown) deliverables cleanly as styled UTF-8 HTML when viewed inline.
 */

const TEXT_EXT_RE = /\.(md|markdown|txt|csv|tsv|json|html|htm|xml|log|yaml|yml|css|js|ts)$/i;
const MD_EXT_RE = /\.(md|markdown)$/i;

export function ensureUtf8Mime(mime: string | null | undefined, filename?: string | null): string {
  const raw = String(mime ?? '').trim();
  const base = raw || (MD_EXT_RE.test(String(filename ?? '')) ? 'text/markdown' : 'application/octet-stream');
  if (/charset=/i.test(base)) return base;
  const lower = base.toLowerCase();
  if (
    lower.startsWith('text/') ||
    lower === 'application/json' ||
    lower.endsWith('+json') ||
    lower === 'application/xml' ||
    lower.endsWith('+xml') ||
    (lower === 'application/octet-stream' && TEXT_EXT_RE.test(String(filename ?? '')))
  ) {
    const resolved = lower === 'application/octet-stream' ? 'text/plain' : base;
    return `${resolved}; charset=utf-8`;
  }
  return base;
}

export function isMarkdownFile(mime: string | null | undefined, filename?: string | null): boolean {
  const lower = String(mime ?? '').trim().toLowerCase().split(';')[0].trim();
  if (lower === 'text/markdown' || lower === 'text/x-markdown') return true;
  return MD_EXT_RE.test(String(filename ?? '').trim());
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderInline(raw: string): string {
  let out = escapeHtml(raw);
  // Inline code first so markers inside code aren't formatted
  const codes: string[] = [];
  out = out.replace(/`([^`]+)`/g, (_, c: string) => {
    const idx = codes.length;
    codes.push(`<code>${c}</code>`);
    return `@@CODE${idx}@@`;
  });
  // Safe http(s) links
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  // Bold + italic
  out = out.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  // Restore inline code
  out = out.replace(/@@CODE(\d+)@@/g, (_, idx: string) => codes[Number(idx)] ?? '');
  return out;
}

export function markdownToHtmlBody(markdown: string): string {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = line.match(/^\s*```([a-zA-Z0-9_-]*)\s*$/);
    if (fence) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      out.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    // Horizontal rule
    if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) {
      out.push('<hr />');
      i += 1;
      continue;
    }

    // Heading (# .. ####)
    const heading = line.match(/^\s*(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = Math.min(6, heading[1].length);
      out.push(`<h${level}>${renderInline(heading[2].trim())}</h${level}>`);
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const bq: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        bq.push(renderInline(lines[i].replace(/^\s*>\s?/, '')));
        i += 1;
      }
      out.push(`<blockquote>${bq.join('<br />')}</blockquote>`);
      continue;
    }

    // Pipe table (header + separator row)
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])
    ) {
      const splitRow = (r: string) =>
        r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const headers = splitRow(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        bodyRows.push(splitRow(lines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${bodyRows.map((r) => `<tr>${headers.map((_, ci) => `<td>${renderInline(r[ci] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody>`;
      out.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // Unordered list / task checkboxes
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const rawItem = lines[i].replace(/^\s*[-*+]\s+/, '');
        const chk = rawItem.match(/^\[( |x|X)\]\s+(.*)$/);
        if (chk) {
          const checked = chk[1].toLowerCase() === 'x';
          items.push(
            `<li class="task-item"><input type="checkbox" disabled${checked ? ' checked' : ''} /> <span>${renderInline(chk[2])}</span></li>`,
          );
        } else {
          items.push(`<li>${renderInline(rawItem)}</li>`);
        }
        i += 1;
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
        i += 1;
      }
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // Paragraph (coalesce consecutive plain lines)
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(#{1,6}\s+|```|[-*+]\s+|\d+\.\s+|>\s?|(---|\*\*\*|___)\s*$)/.test(lines[i])
    ) {
      para.push(renderInline(lines[i].trim()));
      i += 1;
    }
    out.push(`<p>${para.join('<br />')}</p>`);
  }

  return out.join('\n');
}

export function renderMarkdownHtml(markdown: string, filename: string, downloadHref = '?download=1'): string {
  const safeTitle = escapeHtml(filename || 'deliverable.md');
  const bodyHtml = markdownToHtmlBody(markdown);
  const rawDataUri = 'data:text/markdown;charset=utf-8,' + encodeURIComponent(markdown);
  return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 28px 16px 48px;
      background: #f5f6f8;
      color: #1f2937;
      font-family: Inter, 'Segoe UI', system-ui, -apple-system, Roboto, 'Helvetica Neue', Arial, sans-serif;
      font-size: 15px;
      line-height: 1.68;
    }
    .sheet {
      max-width: 880px;
      margin: 0 auto;
      background: #ffffff;
      border: 1px solid #e5e7eb;
      border-radius: 14px;
      box-shadow: 0 4px 20px rgba(15, 23, 42, 0.05);
      overflow: hidden;
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 24px;
      background: #fbfbfc;
      border-bottom: 1px solid #e5e7eb;
      font-size: 13px;
      color: #4b5563;
    }
    .filename { font-weight: 600; color: #111827; word-break: break-all; }
    .dl-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      border-radius: 8px;
      border: 1px solid #d1d5db;
      background: #ffffff;
      color: #111827;
      text-decoration: none;
      font-weight: 500;
      white-space: nowrap;
    }
    .dl-btn:hover { background: #f3f4f6; }
    article { padding: 28px 32px 36px; }
    h1, h2, h3, h4 { color: #111827; line-height: 1.35; margin: 1.4em 0 0.55em; }
    h1 { font-size: 1.65rem; margin-top: 0; padding-bottom: 0.4em; border-bottom: 1px solid #e5e7eb; }
    h2 { font-size: 1.3rem; }
    h3 { font-size: 1.08rem; }
    p { margin: 0.7em 0; }
    ul, ol { margin: 0.6em 0 0.9em; padding-left: 1.5em; }
    li { margin: 0.28em 0; }
    li.task-item { list-style: none; margin-left: -1.2em; display: flex; align-items: flex-start; gap: 8px; }
    li.task-item input[type="checkbox"] { margin-top: 5px; accent-color: #16a34a; }
    code {
      background: #f3f4f6;
      color: #111827;
      padding: 1px 6px;
      border-radius: 5px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.9em;
    }
    pre {
      background: #111827;
      color: #f9fafb;
      padding: 14px 16px;
      border-radius: 10px;
      overflow-x: auto;
      margin: 1em 0;
    }
    pre code { background: transparent; color: inherit; padding: 0; font-size: 13px; }
    blockquote {
      margin: 1em 0;
      padding: 10px 16px;
      border-left: 4px solid #22c55e;
      background: #f0fdf4;
      color: #14532d;
      border-radius: 0 8px 8px 0;
    }
    hr { border: 0; border-top: 1px solid #e5e7eb; margin: 1.5em 0; }
    .table-wrap { overflow-x: auto; margin: 1em 0; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th, td { border: 1px solid #e5e7eb; padding: 8px 10px; text-align: left; vertical-align: top; }
    th { background: #f9fafb; font-weight: 600; }
    a { color: #15803d; }
  </style>
</head>
<body>
  <main class="sheet">
    <header class="topbar">
      <span class="filename">${safeTitle}</span>
      <a class="dl-btn" href="${rawDataUri}" download="${safeTitle}" data-direct-href="${escapeHtml(downloadHref)}">Tải file gốc (.md)</a>
    </header>
    <article>${bodyHtml}</article>
  </main>
</body>
</html>`;
}
