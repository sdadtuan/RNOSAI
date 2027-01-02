'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { DetailPageLayout } from '@/components/layout';
import { SeoPageShell } from '@/components/seo';
import {
  approveSeoContent,
  fetchSeoAeoChecklist,
  fetchSeoContentDetail,
  fetchSeoContentVersion,
  fetchSeoContentVersionDiff,
  fetchSeoContentVersions,
  patchSeoContent,
  restoreSeoContentVersion,
  saveSeoContentVersion,
  setSeoApprovalBackup,
  staffMe,
  staffRefresh,
  updateSeoContentStatus,
  type SeoAeoChecklistResponse,
  type SeoContentRow,
} from '@/lib/api';
import {
  clearSession,
  getAccessToken,
  getRefreshToken,
  getStoredUser,
  updateAccessToken,
  updateStoredUser,
  type StoredStaffUser,
} from '@/lib/auth';
import { canApproveSeo, canViewSeoContent, canWriteSeo, isSeoAccountManager } from '@/lib/seo/caps';
import { seoContentAuditDetailEnabled } from '@/lib/seo/flags';
import { useSeoRuntimeFlags } from '@/lib/seo/use-seo-runtime-flags';
import { ContentIndexStatus } from '@/components/seo-report/ContentIndexStatus';
import { withSeoCustomerHref } from '@/lib/seo-uat-batch3';
import { seoStatusLabelVi } from '@/lib/seo-uat-batch5-5';
import { countMarkdownWords, seoBodyChecklist } from '@/lib/seo-uat-consolidated';
import {
  REAPPROVAL_WARNING,
  detectSeoEscalation,
  displayStaffName,
  emptyBriefForm,
  formatIctDateTime,
  parseBriefForm,
  serializeBriefForm,
  type SeoBriefForm,
} from '@/lib/seo-uat-batch4';

const REVIEW_STAGES = ['seo_review', 'aeo_review', 'technical_review', 'client_review'] as const;

const STATUS_OPTIONS = [
  'idea',
  'researching',
  'brief_ready',
  'in_writing',
  'seo_review',
  'aeo_review',
  'technical_review',
  'client_review',
  'approved',
  'published',
  'monitoring',
  'refresh_required',
  'archived',
];

type VersionRow = {
  id: number;
  version_number: number;
  changes_summary: string;
  created_by: string;
  created_by_name?: string;
  created_at: string | null;
  created_at_ict?: string;
};

export default function SeoContentDetailPage() {
  useSeoRuntimeFlags();
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const contentId = Number.parseInt(params.id, 10);
  const [user, setUser] = useState<StoredStaffUser | null>(null);
  const [content, setContent] = useState<SeoContentRow | null>(null);
  const [checklist, setChecklist] = useState<SeoAeoChecklistResponse | null>(null);
  const [versions, setVersions] = useState<VersionRow[]>([]);
  const [panel, setPanel] = useState<'brief' | 'body' | 'versions'>('brief');
  const [bodyDraft, setBodyDraft] = useState('');
  const [briefForm, setBriefForm] = useState<SeoBriefForm>(emptyBriefForm());
  const [briefExtras, setBriefExtras] = useState<Record<string, unknown>>({});
  const [showBriefJson, setShowBriefJson] = useState(false);
  const [bodyPreview, setBodyPreview] = useState(false);
  const [selectedVersion, setSelectedVersion] = useState<VersionRow | null>(null);
  const [versionBody, setVersionBody] = useState('');
  const [diffLines, setDiffLines] = useState<Array<{ kind: 'same' | 'add' | 'del'; text: string }>>([]);
  const [diffAgainst, setDiffAgainst] = useState('');
  const [backupName, setBackupName] = useState('');
  const [backupEmail, setBackupEmail] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [token, setToken] = useState('');
  const auditOn = seoContentAuditDetailEnabled();

  const ensureAuth = useCallback(async (): Promise<string | null> => {
    let access = getAccessToken();
    if (!access) {
      router.replace('/login');
      return null;
    }
    const cached = getStoredUser();
    if (cached) setUser(cached);
    try {
      const me = await staffMe(access);
      setUser(me);
      updateStoredUser(me);
      if (!canViewSeoContent(me)) {
        setError('Không có quyền xem content');
        return null;
      }
      return access;
    } catch {
      const refresh = getRefreshToken();
      if (!refresh) {
        clearSession();
        router.replace('/login');
        return null;
      }
      const out = await staffRefresh(refresh);
      updateAccessToken(out.access_token);
      access = out.access_token;
      const me = await staffMe(access);
      setUser(me);
      updateStoredUser(me);
      return access;
    }
  }, [router]);

  const reload = useCallback(
    async (access: string) => {
      if (Number.isNaN(contentId)) return;
      setLoading(true);
      setError('');
      try {
        const [detail, cl, vers] = await Promise.all([
          fetchSeoContentDetail(access, contentId),
          fetchSeoAeoChecklist(access, contentId),
          fetchSeoContentVersions(access, contentId),
        ]);
        setContent(detail.content);
        setBodyDraft(detail.content.body_html ?? '');
        const parsed = parseBriefForm(detail.content.brief ?? {});
        setBriefForm(parsed.form);
        setBriefExtras(parsed.extras);
        setChecklist(cl.checklist);
        setVersions(vers.versions);
        setBackupName(detail.content.backup_approver?.backup_name ?? '');
        setBackupEmail(detail.content.backup_approver?.backup_email ?? '');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Không tải được content');
      } finally {
        setLoading(false);
      }
    },
    [contentId],
  );

  useEffect(() => {
    void (async () => {
      const access = await ensureAuth();
      if (!access) return;
      setToken(access);
      await reload(access);
    })();
  }, [ensureAuth, reload]);

  const logout = () => {
    clearSession();
    router.push('/login');
  };

  const canWrite = canWriteSeo(user);
  const backupMatch =
    Boolean(content?.backup_approver) &&
    [user?.email, user?.id].some((value) => {
      const current = String(value ?? '').toLowerCase();
      return (
        current &&
        (current === String(content?.backup_approver?.backup_email ?? '').toLowerCase() ||
          current === String(content?.backup_approver?.backup_staff_id ?? '').toLowerCase())
      );
    });
  const canApprove = canApproveSeo(user) || backupMatch;
  const currentStage = content?.workflow_status ?? '';
  const escalation = detectSeoEscalation({ title: content?.title, brief: content?.brief });
  const needsReapproval = Boolean(content?.needs_reapproval);

  const pendingApprovalStage = useMemo(() => {
    if (!content?.approvals) return null;
    if (REVIEW_STAGES.includes(currentStage as (typeof REVIEW_STAGES)[number])) return currentStage;
    return null;
  }, [content, currentStage]);

  async function handleStatusChange(next: string) {
    if (!canWrite || !content) return;
    const access = await ensureAuth();
    if (!access) return;
    setBusy(true);
    try {
      await updateSeoContentStatus(access, content.id, { workflow_status: next });
      await reload(access);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Chuyển trạng thái thất bại');
    } finally {
      setBusy(false);
    }
  }

  async function handleApprove(approved: boolean, requestChanges = false) {
    if (!canApprove || !content || !pendingApprovalStage) return;
    const notes =
      window.prompt(
        requestChanges ? 'Nội dung yêu cầu sửa' : approved ? 'Ghi chú duyệt (tuỳ chọn)' : 'Lý do từ chối',
      ) ?? '';
    if ((requestChanges || !approved) && !notes.trim()) {
      setError('Cần ghi chú khi từ chối hoặc yêu cầu sửa');
      return;
    }
    const access = await ensureAuth();
    if (!access) return;
    setBusy(true);
    try {
      await approveSeoContent(access, content.id, {
        stage: pendingApprovalStage,
        approved,
        notes,
        request_changes: requestChanges,
      });
      await reload(access);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Approval thất bại');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveBody() {
    if (!canWrite || !content) return;
    const access = await ensureAuth();
    if (!access) return;
    setBusy(true);
    try {
      await saveSeoContentVersion(access, content.id, {
        body_html: bodyDraft,
        changes_summary: 'Chỉnh sửa từ ops-web',
      });
      await reload(access);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Lưu body thất bại');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveBrief() {
    if (!canWrite || !content) return;
    const access = await ensureAuth();
    if (!access) return;
    setBusy(true);
    try {
      await patchSeoContent(access, content.id, {
        brief: serializeBriefForm(briefForm, briefExtras, content.brief ?? {}),
      });
      await reload(access);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Lưu brief thất bại');
    } finally {
      setBusy(false);
    }
  }

  async function handlePatchTitle() {
    if (!canWrite || !content) return;
    const title = window.prompt('Tiêu đề mới', content.title);
    if (!title?.trim()) return;
    const access = await ensureAuth();
    if (!access) return;
    await patchSeoContent(access, content.id, { title: title.trim() });
    await reload(access);
  }

  async function handleViewVersion(version: VersionRow) {
    const access = await ensureAuth();
    if (!access) return;
    const out = await fetchSeoContentVersion(access, contentId, version.id);
    setSelectedVersion(version);
    setVersionBody(out.version.body_html ?? '');
    setDiffLines([]);
  }

  async function handleDiffVersion(version: VersionRow) {
    const access = await ensureAuth();
    if (!access) return;
    const against = diffAgainst ? Number.parseInt(diffAgainst, 10) : undefined;
    const out = await fetchSeoContentVersionDiff(access, contentId, version.id, against);
    setSelectedVersion(version);
    setVersionBody('');
    setDiffLines(out.lines);
  }

  async function handleRestoreVersion(version: VersionRow) {
    if (!canWrite) return;
    const access = await ensureAuth();
    if (!access) return;
    setBusy(true);
    try {
      await restoreSeoContentVersion(access, contentId, version.id);
      await reload(access);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Khôi phục thất bại');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveBackup() {
    if (!content || !(canApproveSeo(user) || isSeoAccountManager(user))) return;
    const access = await ensureAuth();
    if (!access) return;
    setBusy(true);
    try {
      await setSeoApprovalBackup(access, content.customer_id, {
        backup_name: backupName.trim(),
        backup_email: backupEmail.trim(),
        backup_staff_id: backupEmail.trim(),
      });
      await reload(access);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không lưu được người duyệt dự phòng');
    } finally {
      setBusy(false);
    }
  }

  const briefJson = serializeBriefForm(briefForm, briefExtras, content?.brief ?? {});

  return (
    <SeoPageShell
      user={user}
      onLogout={logout}
      loading={!user}
      hideToolbar
      title="Nội dung"
      breadcrumb={[
        { label: 'SEO / AEO', href: '/seo/hub' },
        { label: 'Nội dung', href: withSeoCustomerHref('/seo/content', { customerId: content?.customer_id != null ? String(content.customer_id) : '' }) },
        { label: content?.title ?? `#${contentId}` },
      ]}
    >
      <DetailPageLayout
        backHref={withSeoCustomerHref('/seo/content', { customerId: content?.customer_id != null ? String(content.customer_id) : '' })}
        backLabel="← Pipeline"
        title={content?.title ?? 'Chi tiết nội dung'}
        subtitle={
          content
            ? `#${content.id} · ${seoStatusLabelVi(content.workflow_status)}${
                content.target_keyword?.phrase ? ` · KW: ${content.target_keyword.phrase}` : ''
              }`
            : undefined
        }
        actions={
          <>
            {canWrite && content && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handlePatchTitle()}>
                Sửa tiêu đề
              </button>
            )}
            {canWrite && content && (
              <select
                value={content.workflow_status}
                disabled={busy}
                onChange={(e) => void handleStatusChange(e.target.value)}
              >
                {STATUS_OPTIONS.map((s) => (
                  <option key={s} value={s}>
                    {seoStatusLabelVi(s)}
                  </option>
                ))}
              </select>
            )}
          </>
        }
      >
        {error && <p className="error">{error}</p>}
        {auditOn && token && content ? (
          <ContentIndexStatus
            token={token}
            customerId={String(content.customer_id)}
            contentId={content.id}
            period={content.publish_date ? content.publish_date.slice(0, 7) : new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 7)}
          />
        ) : null}
        {needsReapproval && <p className="error">{REAPPROVAL_WARNING}</p>}
        {(content?.escalation_required || escalation.required) && (
          <p className="error">
            Cần duyệt cấp cao hơn: {content?.escalation_reason || escalation.reasons.join('; ')}
          </p>
        )}
        {loading ? (
          <p className="muted">Đang tải…</p>
        ) : !content ? (
          <p className="error">Không tìm thấy content</p>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 2.2fr) minmax(240px, 0.8fr)', gap: '1rem' }}>
            <div className="page-card stack-gap">
              <div className="tabs" style={{ marginBottom: '1rem' }}>
                {(['brief', 'body', 'versions'] as const).map((p) => (
                  <button
                    key={p}
                    type="button"
                    className={panel === p ? 'tab active' : 'tab'}
                    onClick={() => setPanel(p)}
                  >
                    {p === 'brief' ? 'Brief' : p === 'body' ? 'Body' : 'Versions'}
                  </button>
                ))}
              </div>

              {panel === 'brief' && (
                <div className="stack-gap">
                  <label>
                    Từ khoá chính
                    <input
                      value={briefForm.primary_keyword}
                      disabled={!canWrite}
                      onChange={(e) => setBriefForm({ ...briefForm, primary_keyword: e.target.value })}
                    />
                  </label>
                  <label>
                    Từ khoá phụ
                    <textarea
                      rows={3}
                      value={briefForm.secondary_keywords}
                      disabled={!canWrite}
                      onChange={(e) => setBriefForm({ ...briefForm, secondary_keywords: e.target.value })}
                    />
                  </label>
                  <label>
                    Search Intent
                    <input
                      value={briefForm.search_intent}
                      disabled={!canWrite}
                      onChange={(e) => setBriefForm({ ...briefForm, search_intent: e.target.value })}
                    />
                  </label>
                  <label>
                    Đối tượng mục tiêu
                    <input
                      value={briefForm.target_audience}
                      disabled={!canWrite}
                      onChange={(e) => setBriefForm({ ...briefForm, target_audience: e.target.value })}
                    />
                  </label>
                  <label>
                    Dàn ý H2/H3
                    <textarea
                      rows={6}
                      value={briefForm.outline}
                      disabled={!canWrite}
                      onChange={(e) => setBriefForm({ ...briefForm, outline: e.target.value })}
                    />
                  </label>
                  <label>
                    Ghi chú
                    <textarea
                      rows={3}
                      value={briefForm.notes}
                      disabled={!canWrite}
                      onChange={(e) => setBriefForm({ ...briefForm, notes: e.target.value })}
                    />
                  </label>
                  <label>
                    CTA
                    <input
                      value={briefForm.cta}
                      disabled={!canWrite}
                      onChange={(e) => setBriefForm({ ...briefForm, cta: e.target.value })}
                    />
                  </label>
                  <label>
                    Internal links
                    <textarea
                      rows={3}
                      value={briefForm.internal_links}
                      disabled={!canWrite}
                      onChange={(e) => setBriefForm({ ...briefForm, internal_links: e.target.value })}
                    />
                  </label>
                  <label>
                    Độ dài mục tiêu
                    <input
                      value={briefForm.target_length}
                      disabled={!canWrite}
                      onChange={(e) => setBriefForm({ ...briefForm, target_length: e.target.value })}
                    />
                  </label>
                  {canWrite && (
                    <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void handleSaveBrief()}>
                      Lưu brief
                    </button>
                  )}
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowBriefJson((v) => !v)}>
                    {showBriefJson ? 'Ẩn JSON nâng cao' : 'Xem JSON nâng cao'}
                  </button>
                  {showBriefJson && (
                    <pre style={{ whiteSpace: 'pre-wrap', fontSize: '0.85rem' }}>{JSON.stringify(briefJson, null, 2)}</pre>
                  )}
                </div>
              )}

              {panel === 'body' && (
                <>
                  <div className="page-actions">
                    <button type="button" className="btn btn-secondary btn-sm" disabled={!canWrite} onClick={() => setBodyDraft((value) => `# ${value}`)}>H1</button>
                    <button type="button" className="btn btn-secondary btn-sm" disabled={!canWrite} onClick={() => setBodyDraft((value) => `## ${value}`)}>H2</button>
                    <button type="button" className="btn btn-secondary btn-sm" disabled={!canWrite} onClick={() => setBodyDraft((value) => `**${value}**`)}>Đậm</button>
                    <button type="button" className="btn btn-secondary btn-sm" disabled={!canWrite} onClick={() => setBodyDraft((value) => `${value}\n[liên kết](https://example.test/)`)}>Link</button>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setBodyPreview((value) => !value)}>{bodyPreview ? 'Sửa' : 'Xem trước'}</button>
                    <span className="muted">{countMarkdownWords(bodyDraft)} từ</span>
                  </div>
                  {bodyPreview ? (
                    <pre style={{ whiteSpace: 'pre-wrap' }}>{bodyDraft}</pre>
                  ) : (
                    <textarea
                      value={bodyDraft}
                      onChange={(e) => setBodyDraft(e.target.value)}
                      rows={18}
                      style={{ width: '100%', fontFamily: 'monospace' }}
                      disabled={!canWrite}
                    />
                  )}
                  <ul>
                    {seoBodyChecklist({ title: content?.title ?? '', body: bodyDraft, keyword: briefForm.primary_keyword, meta: briefForm.notes }).map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                  {canWrite && (
                    <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void handleSaveBody()}>
                      Lưu version
                    </button>
                  )}
                </>
              )}

              {panel === 'versions' && (
                <div className="stack-gap">
                  <label>
                    So với version id (để trống = bản hiện tại)
                    <input value={diffAgainst} onChange={(e) => setDiffAgainst(e.target.value)} />
                  </label>
                  <ul>
                    {versions.map((v) => (
                      <li key={v.id} style={{ marginBottom: '0.6rem' }}>
                        v{v.version_number} — {v.changes_summary || '—'} ·{' '}
                        {displayStaffName(v.created_by, v.created_by_name)} ·{' '}
                        {v.created_at_ict || formatIctDateTime(v.created_at)}
                        <div className="page-actions" style={{ marginTop: '0.35rem' }}>
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleViewVersion(v)}>
                            Xem
                          </button>
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleDiffVersion(v)}>
                            Diff
                          </button>
                          {canWrite && (
                            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void handleRestoreVersion(v)}>
                              Khôi phục
                            </button>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                  {selectedVersion && versionBody && (
                    <pre style={{ whiteSpace: 'pre-wrap', fontSize: '0.85rem' }}>{versionBody}</pre>
                  )}
                  {diffLines.length > 0 && (
                    <pre style={{ whiteSpace: 'pre-wrap', fontSize: '0.85rem' }}>
                      {diffLines
                        .map((line) => `${line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '} ${line.text}`)
                        .join('\n')}
                    </pre>
                  )}
                </div>
              )}
            </div>

            <div>
              <div className="page-card stack-gap" style={{ marginBottom: '1rem' }}>
                <h3>Approval timeline</h3>
                <ul style={{ listStyle: 'none', padding: 0 }}>
                  {(content.approvals ?? []).map((a) => (
                    <li key={a.stage} style={{ marginBottom: '0.5rem' }}>
                      <strong>{seoStatusLabelVi(a.stage)}</strong>: {a.status === 'superseded' || needsReapproval ? 'Cần duyệt lại' : seoStatusLabelVi(a.status)}
                      {a.version_number != null ? ` · v${a.version_number}` : ''}
                      {` · ${displayStaffName(a.actor_id, a.actor_name)}`}
                      {a.created_at_ict || a.created_at ? ` · ${a.created_at_ict || formatIctDateTime(a.created_at)}` : ''}
                    </li>
                  ))}
                </ul>
                {canApprove && pendingApprovalStage && (
                  <div className="page-actions" style={{ marginTop: '0.75rem' }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={() => void handleApprove(false)}
                    >
                      Reject
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={() => void handleApprove(false, true)}
                    >
                      Yêu cầu sửa
                    </button>
                    <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void handleApprove(true)}>
                      Approve {pendingApprovalStage}
                    </button>
                  </div>
                )}
              </div>

              <div className="page-card stack-gap" style={{ marginBottom: '1rem' }}>
                <h3>Audit log duyệt</h3>
                <ul>
                  {(content.audit_log ?? []).map((row) => (
                    <li key={row.id}>
                      {row.created_at_ict} · {row.actor_name} ({row.role || '—'}) · {row.action}
                      {row.version_number != null ? ` · v${row.version_number}` : ''}
                      {row.backup_approver ? ' · duyệt thay' : ''}
                      {row.notes ? ` · ${row.notes}` : ''}
                    </li>
                  ))}
                </ul>
                {(canApproveSeo(user) || isSeoAccountManager(user)) && (
                  <div className="stack-gap">
                    <label>
                      Người duyệt dự phòng
                      <input value={backupName} onChange={(e) => setBackupName(e.target.value)} placeholder="Họ tên" />
                    </label>
                    <input value={backupEmail} onChange={(e) => setBackupEmail(e.target.value)} placeholder="Email hoặc staff id" />
                    <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void handleSaveBackup()}>
                      Lưu người dự phòng
                    </button>
                  </div>
                )}
              </div>

              <div className="page-card stack-gap">
                <h3>AEO checklist</h3>
                {checklist ? (
                  <>
                    <p>
                      {checklist.done_count}/{checklist.total} ({checklist.score_pct}%)
                    </p>
                    <ul>
                      {checklist.items.map((item) => (
                        <li key={item.label}>
                          {item.done ? '☑' : '☐'} {item.label}
                        </li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <p className="muted">Chưa có checklist</p>
                )}
                <p className="muted" style={{ marginTop: '0.5rem' }}>
                  SEO: {content.seo_score ?? '—'} · AEO: {content.aeo_score ?? '—'}
                </p>
              </div>
            </div>
          </div>
        )}
      </DetailPageLayout>
    </SeoPageShell>
  );
}
