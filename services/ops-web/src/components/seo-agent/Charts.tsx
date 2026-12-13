import { formatViNumber } from '@/lib/seo/vi-format';

export function ClicksChart({ points }: { points: Array<{ week: string; clicks: number }> }) {
  if (!points.length) return <p className="hint">Chưa có dữ liệu GSC cho kỳ này.</p>;
  const width = 640;
  const height = 230;
  const left = 48;
  const right = 16;
  const top = 18;
  const bottom = 34;
  const max = Math.max(1, ...points.map((point) => point.clicks));
  const step = max <= 1500 ? 500 : Math.ceil(max / 3 / 100) * 100;
  const ceiling = step * 3;
  const innerW = width - left - right;
  const innerH = height - top - bottom;
  const x = (index: number) => left + (points.length === 1 ? innerW / 2 : (index / (points.length - 1)) * innerW);
  const y = (value: number) => top + innerH - (value / ceiling) * innerH;
  const coords = points.map((point, index) => `${x(index)},${y(point.clicks)}`).join(' ');
  const area = `${left},${top + innerH} ${coords} ${x(points.length - 1)},${top + innerH}`;
  const label = points.map((point) => `${point.week} ${point.clicks}`).join(', ');
  return (
    <div>
      <svg viewBox={`0 0 ${width} ${height}`} width="100%" height="230" role="img" aria-label={`Lượt click 8 tuần: ${label}`}>
        {[0, 1, 2, 3].map((index) => {
          const value = step * index;
          const yy = y(value);
          return (
            <g key={value}>
              <line x1={left} x2={width - right} y1={yy} y2={yy} stroke="#e6e0d4" />
              <text x={left - 8} y={yy + 4} textAnchor="end" fontSize="11" fill="#4a544c">{formatViNumber(value)}</text>
            </g>
          );
        })}
        <polygon points={area} fill="rgba(23,105,47,0.10)" />
        <polyline points={coords} fill="none" stroke="#17692f" strokeWidth="2.5" />
        {points.map((point, index) => (
          <g key={point.week}>
            <circle cx={x(index)} cy={y(point.clicks)} r="3.5" fill="#fffdf8" stroke="#17692f" strokeWidth="2" />
            <text x={x(index)} y={y(point.clicks) - 8} textAnchor="middle" fontSize="10.5" fill="#0d3a22" fontWeight="600">{formatViNumber(point.clicks)}</text>
            <text x={x(index)} y={height - 12} textAnchor="middle" fontSize="11" fill="#4a544c">{point.week.replace(/^\d{4}-W/, 'T')}</text>
          </g>
        ))}
      </svg>
      <table className="sr-only">
        <caption>Lượt click 8 tuần gần nhất</caption>
        <thead><tr><th>Tuần</th><th>Lượt click</th></tr></thead>
        <tbody>{points.map((point) => <tr key={point.week}><td>{point.week}</td><td>{point.clicks}</td></tr>)}</tbody>
      </table>
    </div>
  );
}

export function RankChart({
  buckets,
  source,
}: {
  buckets: { top3: number; top4_10: number; top11_20: number; out20: number; tracked_total: number };
  source: 'gsc' | 'wf15';
}) {
  const bars = [
    { label: 'Top 3', value: buckets.top3, fill: '#17692f' },
    { label: 'Top 4–10', value: buckets.top4_10, fill: '#2a7a3d' },
    { label: 'Top 11–20', value: buckets.top11_20, fill: '#8fbf9a' },
    { label: 'Ngoài top 20', value: buckets.out20, fill: '#d8d2c6' },
  ];
  const width = 460;
  const height = 230;
  const max = Math.max(5, ...bars.map((bar) => bar.value));
  const step = Math.max(5, Math.ceil(max / 5));
  const ceiling = step * 5;
  const left = 44;
  const top = 20;
  const bottom = 36;
  const innerH = height - top - bottom;
  const y = (value: number) => top + innerH - (value / ceiling) * innerH;
  const caption = source === 'gsc' ? 'nguồn GSC' : 'nguồn WF15 (DataForSEO)';
  return (
    <div>
      <svg viewBox={`0 0 ${width} ${height}`} width="100%" height="230" role="img" aria-label={`Phân bố thứ hạng ${buckets.tracked_total} từ khoá, ${caption}`}>
        {[0, 1, 2, 3, 4, 5].map((index) => {
          const value = step * index;
          const yy = y(value);
          return (
            <g key={value}>
              <line x1={left} x2={444} y1={yy} y2={yy} stroke="#e6e0d4" />
              <text x={left - 8} y={yy + 4} textAnchor="end" fontSize="11" fill="#4a544c">{value}</text>
            </g>
          );
        })}
        {bars.map((bar, index) => {
          const bx = 66 + index * 100;
          return (
            <g key={bar.label}>
              <rect x={bx} y={y(bar.value)} width="56" height={Math.max(0, y(0) - y(bar.value))} rx="4" fill={bar.fill} />
              <text x={bx + 28} y={y(bar.value) - 6} textAnchor="middle" fontSize="12" fontWeight="700" fill="#0d3a22">{bar.value}</text>
              <text x={bx + 28} y={216} textAnchor="middle" fontSize="11" fill="#4a544c">{bar.label}</text>
            </g>
          );
        })}
      </svg>
      <p className="hint" style={{ textAlign: 'center' }}>{buckets.tracked_total} từ khoá · {caption}</p>
      <table className="sr-only">
        <caption>Phân bố thứ hạng</caption>
        <tbody>{bars.map((bar) => <tr key={bar.label}><td>{bar.label}</td><td>{bar.value}</td></tr>)}</tbody>
      </table>
    </div>
  );
}
