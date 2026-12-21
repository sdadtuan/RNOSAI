import { readFileSync } from 'fs';
import { resolve } from 'path';
import { parseDeliverable, parsePricingLibraryWorkbook, taskGroupPrefix } from './catalog-library-xlsx';

describe('catalog-library-xlsx', () => {
  it('parses deliverable suffix', () => {
    expect(parseDeliverable('Mô tả Đầu ra: Project Brief.')).toBe('Project Brief.');
  });

  it('extracts group prefix', () => {
    expect(taskGroupPrefix('ADS-01-01')).toBe('ADS');
  });

  it('reads qa124 workbook counts', async () => {
    const file = resolve(__dirname, '../../../../../tmp/qa124/excel-review-20261123.xlsx');
    const parsed = await parsePricingLibraryWorkbook(readFileSync(file));
    expect(parsed.tasks.length).toBe(364);
    expect(parsed.roles.length).toBeGreaterThanOrEqual(19);
    expect(parsed.config.management_fee_pct).toBe('0.08');
    expect(Number(parsed.config.target_margin_pct)).toBe(0.4);
    const bot = parsed.tasks.find((t) => t.code === 'BOT-01-02');
    expect(bot?.hours).toBe(2.5);
    expect(bot?.labor_cost).toBe(375000);
    expect(bot?.management_fee).toBe(30000);
    expect(bot?.sell_price).toBe(675000);
  });
});