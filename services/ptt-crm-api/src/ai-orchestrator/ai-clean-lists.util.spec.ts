import { cleanList, cleanListsDeep } from './ai-clean-lists.util';

describe('cleanListsDeep', () => {
  it('drops empty strings and lone punctuation and dedupes KPI lists', () => {
    const sol = { kpis: [{ name: 'Doanh thu', target: '500tr' }, '', { name: 'Khách', target: '+30%' }, ',', { name: 'Doanh thu', target: '500tr' }, '  '] };
    expect(cleanListsDeep(sol).kpis).toEqual([{ name: 'Doanh thu', target: '500tr' }, { name: 'Khách', target: '+30%' }]);
  });

  it('trims and dedupes string lists case-insensitively, keeps non-list arrays intact', () => {
    const b = { needs: [' Tăng khách ', 'tăng khách', '-', 'Video'], timeline: '3 tháng' };
    expect(cleanListsDeep(b)).toEqual({ needs: ['Tăng khách', 'Video'], timeline: '3 tháng' });
    expect(cleanList(['a', 'a'])).toEqual(['a']);
  });

  it('recurses into nested objects such as marketing_plan.kpi.kpis', () => {
    const mp = { kpi: { kpis: ['', 'ROAS ≥ 4', 'ROAS ≥ 4'] } };
    expect(cleanListsDeep(mp)).toEqual({ kpi: { kpis: ['ROAS ≥ 4'] } });
  });
});

it('parses JSON-encoded objects inside lists', () => {
  const sol = { kpis: [{ name: 'A' }, '{"name":"B","target":"x"}', ','] };
  expect(cleanListsDeep(sol).kpis).toEqual([{ name: 'A' }, { name: 'B', target: 'x' }]);
});
