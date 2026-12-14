'use client';

import { useState } from 'react';

function tokenise(line: string): Array<{ cls: string; text: string }> {
  const parts: Array<{ cls: string; text: string }> = [];
  const pattern = /("(?:\\.|[^"\\])*")\s*:|("(?:\\.|[^"\\])*")|(-?\d+(?:\.\d+)?)|([{}\[\]:,])/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(line))) {
    if (match.index > last) parts.push({ cls: '', text: line.slice(last, match.index) });
    if (match[1]) parts.push({ cls: 'k', text: match[1] });
    else if (match[2]) parts.push({ cls: 's', text: match[2] });
    else if (match[3]) parts.push({ cls: 'num', text: match[3] });
    else if (match[4]) parts.push({ cls: 'p', text: match[4] });
    last = match.index + match[0].length;
  }
  if (last < line.length) parts.push({ cls: '', text: line.slice(last) });
  return parts;
}

export function JsonLdBlock({ value }: { value: unknown }) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? {}, null, 2);
  const lines = text.split('\n');
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="card2" data-sa="code-card">
      <div className="ch">
        <h3>JSON-LD đề xuất</h3>
        <button type="button" className="copybtn" data-sa="copy" onClick={() => void copy()}>{copied ? 'Đã copy' : '⧉ Copy'}</button>
      </div>
      <div className="cb">
        <div className="code" data-sa="code">
          {lines.map((line, index) => (
            <div className="ln" key={index}>
              <span className="n">{index + 1}</span>
              <span className="c">{tokenise(line).map((part, partIndex) => part.cls ? <span key={partIndex} className={part.cls}>{part.text}</span> : <span key={partIndex}>{part.text}</span>)}</span>
            </div>
          ))}
        </div>
        <p className="hint">Các link sameAs chỉ lấy từ hồ sơ thương hiệu đã khai báo. Chỗ nào chưa có dữ liệu thật thì để dạng giữ chỗ.</p>
      </div>
    </div>
  );
}
