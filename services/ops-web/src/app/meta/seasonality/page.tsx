'use client';

import { useState } from 'react';
import { metaSeasonalityEnabled } from '@/lib/meta/flags';

interface SeasonRow {
  label: string;
  dateFrom: string;
  dateTo: string;
  effect: string;
}

export default function MetaSeasonalityPage() {
  const [rows, setRows] = useState<SeasonRow[]>([]);
  const [label, setLabel] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  if (!metaSeasonalityEnabled()) {
    return (
      <main style={{ padding: '2rem' }}>
        <p>Lịch mùa vụ đang tắt.</p>
      </main>
    );
  }
  return (
    <main style={{ padding: '2rem' }}>
      <h1>Lịch mùa vụ</h1>
      <p>Chưa có ngày nào. Ngày lễ không được cài sẵn.</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!label || !dateFrom || !dateTo) return;
          setRows((current) => [...current, { label, dateFrom, dateTo, effect: 'tang' }]);
          setLabel('');
        }}
      >
        <input aria-label="Nhãn" value={label} onChange={(event) => setLabel(event.target.value)} />
        <input aria-label="Từ ngày" type="date" value={dateFrom} onChange={(event) => setDateFrom(event.target.value)} />
        <input aria-label="Đến ngày" type="date" value={dateTo} onChange={(event) => setDateTo(event.target.value)} />
        <button type="submit">Thêm</button>
      </form>
      <ul>
        {rows.map((row) => (
          <li key={`${row.dateFrom}-${row.label}`}>
            {row.label}: {row.dateFrom} – {row.dateTo}
          </li>
        ))}
      </ul>
    </main>
  );
}
