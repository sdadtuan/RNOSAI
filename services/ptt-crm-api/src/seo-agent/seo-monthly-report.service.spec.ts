import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import JSZip from 'jszip';
import { NarrativeItem } from './seo-monthly-report.repository';
import { SeoMonthlyReportService } from './seo-monthly-report.service';
import { simulatedMonth, simulatedSections } from './seo-monthly-report.fixtures';
import { snapshotHash } from './seo-monthly-report.util';

const OPEN = { restricted: false, allowedClientIds: [] };

function item(over: Partial<NarrativeItem> & { payload?: Record<string, unknown> } = {}): NarrativeItem {
  return { id: 'n1', status: 'approved', version: 1, clientId: 'c1', payload: { snapshot_hash: 'whatever', sections: simulatedSections() }, createdAt: '2026-12-01T00:00:00Z', decidedBy: 'ceo', decidedAt: '2026-12-02T00:00:00Z', decisionNote: null, ...over };
}

function build(items: NarrativeItem[] = [], sites = [{ id: 's1', domain: 'example.vn', clientId: 'c1', projectId: null }]) {
  const repo: any = {
    customerSites: jest.fn(async (id: string) => (id === '5' ? { name: 'Công ty Mẫu', sites } : null)),
    loadMonth: jest.fn(async (_c: string, _s: string[], period: { month: string }) => simulatedMonth(period.month, period.month === '2026-11' ? 1 : 0.8)),
    listNarratives: jest.fn(async () => items),
    updateDraft: jest.fn(async () => true),
  };
  const narrative: any = { verify: jest.fn(() => []), generate: jest.fn() };
  const agent: any = { getItem: jest.fn() };
  return { service: new SeoMonthlyReportService(repo, narrative, agent), repo, narrative, agent };
}

async function currentHash(service: SeoMonthlyReportService): Promise<string> {
  return snapshotHash((await service.snapshotFor('5', '2026-11', OPEN)).snapshot);
}

async function sheetText(buffer: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buffer);
  const names = Object.keys(zip.files).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  return (await Promise.all(names.map((n) => zip.file(n)!.async('string')))).join('\n');
}

describe('customer PDF is blocked until the narrative is approved for this exact data', () => {
  it('409 narrative_not_approved with no narrative at all', async () => {
    const { service } = build([]);
    await expect(service.exportPdf('5', '2026-11', OPEN)).rejects.toMatchObject({ status: 409, response: { error: 'narrative_not_approved', reason: 'not_approved' } });
  });

  it.each(['pending', 'rejected', 'expired'])('409 when the newest narrative is %s', async (status) => {
    const { service } = build([item({ status })]);
    await expect(service.exportPdf('5', '2026-11', OPEN)).rejects.toBeInstanceOf(ConflictException);
  });

  it('409 snapshot_changed when the numbers moved after approval', async () => {
    const { service } = build([item({ payload: { snapshot_hash: 'old-hash', sections: simulatedSections() } })]);
    await expect(service.exportPdf('5', '2026-11', OPEN)).rejects.toMatchObject({ status: 409, response: { error: 'narrative_not_approved', reason: 'snapshot_changed' } });
  });

  it('returns a PDF when approved and the hash matches', async () => {
    const probe = build([]);
    const hash = await currentHash(probe.service);
    const { service } = build([item({ payload: { snapshot_hash: hash, sections: simulatedSections() } })]);
    const file = await service.exportPdf('5', '2026-11', OPEN);
    expect(file.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    expect(file.filename).toBe('bao-cao-seo_cong-ty-mau_2026-11.pdf');
  });

  it('an older approved version is still used when a newer draft is pending', async () => {
    const probe = build([]);
    const hash = await currentHash(probe.service);
    const { service } = build([item({ id: 'n2', version: 2, status: 'pending' }), item({ payload: { snapshot_hash: hash, sections: simulatedSections() } })]);
    expect((await service.exportPdf('5', '2026-11', OPEN)).buffer.length).toBeGreaterThan(1000);
  });
});

describe('internal Excel always exports, commentary depends on approval', () => {
  it('writes Chưa duyệt in the commentary cells when nothing is approved', async () => {
    const { service } = build([]);
    const file = await service.exportExcel('5', '2026-11', OPEN, 'Nhân viên A');
    const text = await sheetText(file.buffer);
    expect(text).toContain('Chưa duyệt');
    expect(text).not.toContain('Tháng này website nhận');
    expect(file.stats.notApproved).toBeGreaterThanOrEqual(4);
    expect(file.filename).toBe('bao-cao-seo_cong-ty-mau_2026-11.xlsx');
  });

  it('writes the approved text when the hash matches', async () => {
    const probe = build([]);
    const hash = await currentHash(probe.service);
    const { service } = build([item({ payload: { snapshot_hash: hash, sections: simulatedSections() } })]);
    const text = await sheetText((await service.exportExcel('5', '2026-11', OPEN, null)).buffer);
    expect(text).toContain('Tháng này website nhận');
    expect(text).toContain('v1');
  });

  it('treats an approved narrative of older numbers as not approved', async () => {
    const { service } = build([item({ payload: { snapshot_hash: 'stale', sections: simulatedSections() } })]);
    const text = await sheetText((await service.exportExcel('5', '2026-11', OPEN, null)).buffer);
    expect(text).toContain('Chưa duyệt');
    expect(text).not.toContain('Tháng này website nhận');
  });
});

describe('request checks', () => {
  it('rejects a bad month and an unknown customer', async () => {
    const { service } = build();
    await expect(service.status('5', '2026-13', OPEN)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.status('999', '2026-11', OPEN)).rejects.toMatchObject({ status: 404 });
  });

  it('keeps a restricted staff inside their clients', async () => {
    const { service } = build();
    await expect(service.status('5', '2026-11', { restricted: true, allowedClientIds: ['other'] })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.status('5', '2026-11', { restricted: true, allowedClientIds: ['c1'] })).resolves.toBeDefined();
  });

  it('status says whether the PDF can be made', async () => {
    const { service } = build([item({ status: 'pending' })]);
    const status = await service.status('5', '2026-11', OPEN);
    expect(status.pdf_ready).toBe(false);
    expect(status.narrative).toMatchObject({ state: 'pending', stale_reason: 'not_approved' });
  });
});

describe('editing a draft', () => {
  const pending = { id: 'n1', customer_id: '5', client_id: 'c1', proposal_type: 'report_narrative', status: 'pending', payload_json: { report_month: '2026-11' } };

  it('saves a sanitized draft, re-checks the numbers and stamps the current data hash', async () => {
    const { service, agent, repo, narrative } = build();
    agent.getItem.mockResolvedValue(pending);
    narrative.verify.mockReturnValue(['4242']);
    const out = await service.editDraft('n1', { sections: { summary_lines: ['a', 'b', 'c', 'd', 'e', 'f'] } }, OPEN, 'staff@ptt.vn', 'u1');
    expect(out.sections.summary_lines).toHaveLength(5);
    expect(out.unverified_numbers).toEqual(['4242']);
    expect(repo.updateDraft).toHaveBeenCalledWith('n1', expect.objectContaining({ snapshotHash: await currentHash(service), actor: 'staff@ptt.vn', actorUserId: 'u1' }));
  });

  it.each(['approved', 'rejected', 'expired'])('refuses when the item is %s', async (status) => {
    const { service, agent, repo } = build();
    agent.getItem.mockResolvedValue({ ...pending, status });
    await expect(service.editDraft('n1', { sections: {} }, OPEN, 'x', null)).rejects.toMatchObject({ status: 409, response: { error: 'item_not_pending' } });
    expect(repo.updateDraft).not.toHaveBeenCalled();
  });

  it('refuses another item type, another client, a missing item and a lost race', async () => {
    const { service, agent, repo } = build();
    agent.getItem.mockResolvedValue({ ...pending, proposal_type: 'schema' });
    await expect(service.editDraft('n1', {}, OPEN, 'x', null)).rejects.toBeInstanceOf(BadRequestException);
    agent.getItem.mockResolvedValue(pending);
    await expect(service.editDraft('n1', {}, { restricted: true, allowedClientIds: ['zzz'] }, 'x', null)).rejects.toBeInstanceOf(ForbiddenException);
    agent.getItem.mockResolvedValue(null);
    await expect(service.editDraft('n1', {}, OPEN, 'x', null)).rejects.toMatchObject({ status: 404 });
    agent.getItem.mockResolvedValue(pending);
    repo.updateDraft.mockResolvedValue(false);
    await expect(service.editDraft('n1', {}, OPEN, 'x', null)).rejects.toMatchObject({ status: 409 });
  });
});
