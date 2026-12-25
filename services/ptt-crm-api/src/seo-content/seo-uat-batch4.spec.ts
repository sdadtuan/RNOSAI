import { briefRoundTrip, parseBriefForm, serializeBriefForm } from './seo-content-brief';
import { diffVersionText, displayStaffName, formatIctDateTime, restoreSummary } from './seo-content-version.util';
import {
  REAPPROVAL_WARNING,
  assertApprovalAuthority,
  buildApprovalAuditPayload,
  detectSeoEscalation,
  latestVersionApproved,
  publishBlockedReason,
  statusAfterApprovedEdit,
} from './seo-approval-governance';
import { decideAgentItem } from '../seo-agent/seo-approval.util';

describe('SEO UAT batch 4 API helpers', () => {
  it('S5-27 parses old brief JSON into a structured form and round-trips extra keys', () => {
    const old = {
      primary_topic: 'seo tổng thể',
      objective: 'Tăng visibility organic và AEO coverage',
      target_audience: 'Chủ doanh nghiệp',
      sections: ['Answer-first intro', 'FAQ / schema block'],
      checklist: ['Target keyword/question rõ ràng'],
      custom_source: 'legacy-import',
    };
    const parsed = parseBriefForm(old);
    expect(parsed.form.primary_keyword).toBe('seo tổng thể');
    expect(parsed.form.notes).toContain('visibility');
    expect(parsed.form.outline).toContain('Answer-first intro');
    expect(parsed.extras.custom_source).toBe('legacy-import');
    expect(parsed.extras.checklist).toEqual(['Target keyword/question rõ ràng']);
    const round = briefRoundTrip(old);
    expect(round.primary_topic).toBe('seo tổng thể');
    expect(round.custom_source).toBe('legacy-import');
    expect(round.checklist).toEqual(['Target keyword/question rõ ràng']);
    const saved = serializeBriefForm(
      { ...parsed.form, secondary_keywords: 'seo local\nseo content', cta: 'Nhận tư vấn', target_length: '1200' },
      parsed.extras,
      old,
    );
    expect(saved.secondary_keywords).toEqual(['seo local', 'seo content']);
    expect(saved.cta).toBe('Nhận tư vấn');
    expect(saved.custom_source).toBe('legacy-import');
  });

  it('S5-28 shows author names, ICT time, diffs versions, and restore creates a new summary', () => {
    expect(displayStaffName({ stored: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })).toBe('Không rõ tên');
    expect(displayStaffName({ stored: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', resolvedName: 'Lan Anh' })).toBe(
      'Lan Anh',
    );
    expect(formatIctDateTime('2026-12-25T03:00:00.000Z')).toBe('25/12/2026 10:00 ICT (UTC+7)');
    const diff = diffVersionText('dòng cũ\ngiữ nguyên', 'dòng mới\ngiữ nguyên');
    expect(diff.some((row) => row.kind === 'del' && row.text === 'dòng cũ')).toBe(true);
    expect(diff.some((row) => row.kind === 'add' && row.text === 'dòng mới')).toBe(true);
    expect(restoreSummary(2)).toBe('Khôi phục từ phiên bản v2');
  });

  it('S5-29 binds approval to the latest version and blocks publish after edit', () => {
    expect(statusAfterApprovedEdit('approved')).toBe('in_writing');
    expect(statusAfterApprovedEdit('published')).toBe('refresh_required');
    expect(
      latestVersionApproved({
        latestVersionId: 9,
        latestVersionNumber: 3,
        approvedVersionId: 9,
        approvedVersionNumber: 3,
      }),
    ).toBe(true);
    expect(
      publishBlockedReason({
        workflowStatus: 'approved',
        latestVersionId: 10,
        latestVersionNumber: 4,
        approvedVersionId: 9,
        approvedVersionNumber: 3,
        needsReapproval: true,
      }),
    ).toBe(REAPPROVAL_WARNING);
  });

  it('S5-04 keeps Account Manager approval, writes audit fields, blocks escalation, and records backup', () => {
    const now = new Date('2026-12-22T00:00:00.000Z');
    expect(
      decideAgentItem({
        positionCode: 'acm',
        status: 'pending',
        expiresAt: new Date(now.getTime() + 3600_000),
        now,
        decision: 'approved',
        note: null,
      }),
    ).toMatchObject({ ok: true, nextStatus: 'approved' });
    expect(assertApprovalAuthority({ positionCode: 'acm' })).toEqual({ ok: true, backup: false });
    expect(assertApprovalAuthority({ positionCode: 'ae', isBackupApprover: true })).toEqual({
      ok: true,
      backup: true,
    });
    const escalation = detectSeoEscalation({
      proposalType: 'technical_fix',
      title: 'Redirect hàng loạt 12 URL',
      payload: { redirects: ['/a', '/b', '/c'], estimated_cost_usd: 20 },
    });
    expect(escalation.required).toBe(true);
    expect(assertApprovalAuthority({ positionCode: 'acm', escalationRequired: true })).toMatchObject({
      ok: false,
      error: 'escalation_required',
    });
    expect(assertApprovalAuthority({ positionCode: 'mkl', escalationRequired: true })).toEqual({
      ok: true,
      backup: false,
    });
    const audit = buildApprovalAuditPayload({
      actorId: 'u1',
      actorName: 'Minh AM',
      role: 'acm',
      action: 'changes_requested',
      versionId: 4,
      versionNumber: 2,
      notes: 'Thiếu CTA',
      backup: true,
      at: '25/12/2026 10:00 ICT (UTC+7)',
    });
    expect(audit).toMatchObject({
      actor_name: 'Minh AM',
      role: 'acm',
      action: 'changes_requested',
      version_number: 2,
      backup_approver: true,
      notes: 'Thiếu CTA',
    });
  });
});
