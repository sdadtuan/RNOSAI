import { AppConfigService } from '../config/app-config.service';
import { SeoContentRepository } from './seo-content.repository';

describe('SeoContentRepository S5-29b approveStage', () => {
  it('marks previous approvals superseded when reject returns the article to in_writing', async () => {
    const calls: Array<{ text: string; values: unknown[] }> = [];
    const contentRow = {
      id: 42,
      customer_id: 9,
      project_id: null,
      lifecycle_id: null,
      title: 'Bài khách mẫu',
      slug: 'bai-khach-mau',
      content_type: 'blog',
      workflow_status: 'seo_review',
      target_keyword_id: null,
      target_question_id: null,
      intent: '',
      funnel_stage: '',
      owner_staff_id: null,
      due_date: null,
      publish_date: null,
      brief_json: {},
      outline_json: {},
      body_html: '<p>Khách mẫu</p>',
      seo_score: null,
      aeo_score: null,
      created_at: '2026-12-28T00:00:00.000Z',
      updated_at: '2026-12-28T00:00:00.000Z',
      approved_version_id: 3,
      approved_version_number: 1,
      needs_reapproval: false,
    };
    const query = jest.fn(async (text: string, values: unknown[] = []) => {
      calls.push({ text, values });
      const sql = text.replace(/\s+/g, ' ');
      if (sql.includes('FROM seo_aeo.seo_content WHERE id')) return { rows: [contentRow] };
      if (sql.includes('FROM seo_aeo.seo_content_versions')) return { rows: [{ id: '3', version_number: '1' }] };
      return { rows: [] };
    });
    const client = {
      query,
      release: () => undefined,
    };
    const repo = new SeoContentRepository({} as AppConfigService);
    (repo as unknown as { pool: { query: typeof query; connect: () => Promise<typeof client>; end: () => Promise<void> } }).pool = {
      query,
      connect: async () => client,
      end: async () => undefined,
    };

    await repo.approveStage({
      contentId: 42,
      stage: 'seo_review',
      approved: false,
      actorId: 'staff-mau',
      notes: 'Cần sửa mở bài',
      requestChanges: true,
    });

    const texts = calls.map((row) => row.text.replace(/\s+/g, ' '));
    expect(texts.some((sql) => sql.includes("workflow_status = 'in_writing'"))).toBe(true);
    expect(texts.some((sql) => sql.includes('needs_reapproval = TRUE'))).toBe(true);
    expect(texts.some((sql) => sql.includes("SET status = 'superseded'") && sql.includes("status = 'approved'"))).toBe(true);
  });
});
