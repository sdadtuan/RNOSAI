'use client';

import { metaDecisionLogEnabled } from '@/lib/meta/flags';

const SAMPLE = [
  { account: 'act', consecutive: 0, missing: 'chưa có snapshot' },
];

export default function MetaBaselinePage() {
  if (!metaDecisionLogEnabled()) {
    return (
      <main style={{ padding: '2rem' }}>
        <p>Độ đầy đủ dữ liệu nền đang tắt.</p>
      </main>
    );
  }
  return (
    <main style={{ padding: '2rem' }}>
      <h1>Độ đầy đủ dữ liệu nền</h1>
      <table>
        <thead>
          <tr>
            <th>Ad account</th>
            <th>Ngày liên tục</th>
            <th>Thiếu</th>
          </tr>
        </thead>
        <tbody>
          {SAMPLE.map((row) => (
            <tr key={row.account}>
              <td>{row.account}</td>
              <td>{row.consecutive}</td>
              <td>{row.missing}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}
