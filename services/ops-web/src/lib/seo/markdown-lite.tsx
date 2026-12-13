import type { ReactNode } from 'react';

function safeHref(raw: string): string | null {
  const href = raw.trim();
  if (/^https?:\/\//i.test(href)) return href;
  return null;
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /\[([^\]]+)\]\(([^)]+)\)|\*\*([^*]+)\*\*|`([^`]+)`|\[CẦN XÁC MINH\]/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = pattern.exec(text))) {
    if (match.index > last) nodes.push(text.slice(last, match.index));
    if (match[1] && match[2]) {
      const href = safeHref(match[2]);
      nodes.push(href
        ? <a key={`${keyPrefix}-a-${index}`} href={href} rel="noreferrer">{match[1]}</a>
        : <span key={`${keyPrefix}-a-${index}`}>{match[1]}</span>);
    } else if (match[3]) {
      nodes.push(<strong key={`${keyPrefix}-b-${index}`}>{match[3]}</strong>);
    } else if (match[4]) {
      nodes.push(<code key={`${keyPrefix}-c-${index}`}>{match[4]}</code>);
    } else {
      nodes.push(<mark key={`${keyPrefix}-m-${index}`} className="need-verify">[CẦN XÁC MINH]</mark>);
    }
    last = match.index + match[0].length;
    index += 1;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

/** Small Markdown renderer. Emits React elements only; links are http(s). */
export function MarkdownLite({ source }: { source: string }) {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let list: { type: 'ul' | 'ol'; items: string[] } | null = null;
  let paragraph: string[] = [];
  let key = 0;

  const flushParagraph = () => {
    if (!paragraph.length) return;
    const text = paragraph.join(' ').trim();
    paragraph = [];
    if (text) blocks.push(<p key={`p-${key++}`}>{renderInline(text, `p${key}`)}</p>);
  };
  const flushList = () => {
    if (!list) return;
    const current = list;
    list = null;
    const Tag = current.type;
    blocks.push(
      <Tag key={`l-${key++}`}>
        {current.items.map((item, index) => <li key={index}>{renderInline(item, `li${key}-${index}`)}</li>)}
      </Tag>,
    );
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      flushParagraph();
      flushList();
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(trimmed);
    if (heading) {
      flushParagraph();
      flushList();
      const level = heading[1].length;
      const Tag = level === 1 ? 'h2' : level === 2 ? 'h2' : 'h3';
      blocks.push(<Tag key={`h-${key++}`}>{renderInline(heading[2], `h${key}`)}</Tag>);
      continue;
    }
    const bullet = /^[-*]\s+(.*)$/.exec(trimmed);
    const ordered = /^\d+\.\s+(.*)$/.exec(trimmed);
    if (bullet || ordered) {
      flushParagraph();
      const type = bullet ? 'ul' : 'ol';
      if (!list || list.type !== type) {
        flushList();
        list = { type, items: [] };
      }
      list.items.push((bullet ?? ordered)![1]);
      continue;
    }
    flushList();
    paragraph.push(trimmed);
  }
  flushParagraph();
  flushList();
  return <div className="md">{blocks}</div>;
}
