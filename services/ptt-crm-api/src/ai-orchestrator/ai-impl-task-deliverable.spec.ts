
import {
  aiStaffLabel,
  buildImplProjectContext,
  buildImplTaskSystemPrompt,
  isShallowDeliverable,
} from './ai-impl-task.util';
import { parseJsonObjectLenient } from './ai-json-parse.util';

describe('AI Triển khai deliverable upgrade', () => {
  it('builds a compact project context that keeps brand, product, budget, channels and goals', () => {
    const text = buildImplProjectContext({
      lead: { full_name: '[TEST] Nguyễn Minh An', company_name: 'Trà Sữa Béo', need: 'bị ế lâu quá rồi', meta_json: {} },
      presales: {
        quote_sheet: {
          lines: [
            { included: true, qty: 1, item_code: 'BI-01-01', pricing_snapshot: { amount_vnd: 675000, catalog_snapshot_json: { task: 'Tiếp nhận yêu cầu và thông tin thương hiệu' } } },
            { included: false, qty: 1, item_code: 'BI-01-03', pricing_snapshot: { amount_vnd: 100 } },
          ],
        },
      },
      runContext: {
        brief: {
          customer_name: 'Trà Sữa Béo', industry: 'fnb', flagship_product: 'Trà Sữa, Kem Béo', region: 'hồ chí minh, Hà nội',
          target_customers: 'học sinh, sinh viên, nhân viên văn phòng', goals: ['tăng mạnh doanh thu'], needs: ['bị ế lâu quá rồi'],
          budget_hint: '50–100 triệu/tháng', channels: ['facebook', 'google', 'tiktok'], timeline: '3–6 tháng',
        },
        solution: { title: 'Giải pháp tổng thể', strategy: 'Định vị thương hiệu trẻ trung', kpis: [{ name: 'ROAS', target: '≥ 4:1' }], scope_items: ['Quảng cáo trả phí'] },
      },
      plan: { objectives: 'Doanh thu tăng 30‑50%', mp_sections_json: { brief: { content: { solutions: 'Brand Identity, Marketing Automation' } } } },
    });
    for (const fact of ['Trà Sữa Béo', 'Trà Sữa, Kem Béo', '50–100 triệu/tháng', 'tiktok', 'tăng mạnh doanh thu', 'học sinh', 'ROAS', 'Brand Identity', 'Tiếp nhận yêu cầu']) {
      expect(text).toContain(fact);
    }
    expect(text.length).toBeLessThanOrEqual(2200);
  });

  it('does not double the AI prefix in evidence notes', () => {
    expect(aiStaffLabel('AI Graphic Designer')).toBe('AI Graphic Designer');
    expect(aiStaffLabel('Nguyễn Văn A')).toBe('AI Nguyễn Văn A');
  });

  it('flags shallow meta-summary deliverables and accepts detailed ones', () => {
    expect(isShallowDeliverable('Báo cáo chi tiết bao gồm: mục tiêu kinh doanh, yêu cầu chức năng...')).toBe(true);
    const detailed = ['## A', 'x'.repeat(400), '## B', '| a | b |', '| - | - |', '## C', 'y'.repeat(600), '## D', 'z'.repeat(300)].join('\n');
    expect(isShallowDeliverable(detailed)).toBe(false);
  });

  it('system prompt forbids lazy meta-summaries and requires full deliverables', () => {
    const p = buildImplTaskSystemPrompt('marketing-automation-specialist', 'AUTO');
    expect(p).toContain('SẢN PHẨM HOÀN CHỈNH');
    expect(p).toContain('Báo cáo chi tiết bao gồm');
    expect(p).toContain('Phản hồi yêu cầu chỉnh sửa của CEO');
  });

  it('parses JSON whose Markdown string contains raw newlines', () => {
    const raw = '{"summary":"ok","deliverable":"## Mục 1\n| a | b |\n| - | - |\n## Mục 2","checklist":["a"]}';
    const parsed = parseJsonObjectLenient(raw);
    expect(parsed?.deliverable).toContain('## Mục 2');
  });
});
