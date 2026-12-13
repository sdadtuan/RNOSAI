'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { SeoPageShell } from '@/components/seo';
import { AutomationWorkerNotice } from '@/components/automation/AutomationWorkerNotice';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { ApiError } from '@/lib/api';
import { isAutomationApprover, isAutomationWorkerEnabled } from '@/lib/automation-approver';
import { canViewSeoHub } from '@/lib/seo/caps';
import { seoTemplateDisplayName } from '@/lib/seo-template-label';
import {
  commitSeoImport,
  deleteSeoPrompt,
  downloadSeoFile,
  fetchSeoAgentTemplates,
  fetchSeoPromptCatalog,
  fetchSeoPrompts,
  fetchSeoTestRuns,
  previewSeoImport,
  saveSeoOnboarding,
  saveSeoPrompt,
  searchSeoClients,
  searchSeoCustomers,
  startSeoTestRun,
  type SeoTestRun,
} from '@/lib/seo-agent-api';
import styles from '../seo-agent.module.css';

interface PromptDraft {
  id?: string;
  industry: string | null;
  intent: string | null;
  promptText: string;
  priority: number;
}

function clientErrorText(err: unknown): string {
  const status = err instanceof ApiError ? err.status : 0;
  const code = err instanceof Error ? err.message : '';
  if (status === 422 || code.includes('client_not_found')) {
    return 'Không tìm thấy client. Nhập đúng mã (ví dụ ptt) hoặc chọn client có sẵn.';
  }
  if (status === 409 || code.includes('client_ambiguous')) {
    return 'Mã client trùng nhiều dòng. Chọn đúng một client trong danh sách.';
  }
  if (status === 400 || code.includes('invalid_client_id')) {
    return 'UUID client không đúng định dạng.';
  }
  if (status === 401 || status === 403 || code.includes('approver_required')) {
    return 'Chỉ CEO hoặc Marketing Leader được chạy thử workflow.';
  }
  return err instanceof Error && err.message ? err.message : 'Không lưu được. Thử lại.';
}

function runStatusClass(status: string): string {
  if (status === 'dry_run') return styles.statusOk;
  if (status === 'waiting_budget') return styles.statusWait;
  return styles.statusOff;
}

function runStatusLabel(status: string): string {
  if (status === 'dry_run') return 'Đã chạy thử';
  if (status === 'waiting_budget') return 'Chờ trần chi phí';
  if (status === 'worker_disabled') return 'Worker tắt';
  return status;
}

export default function SeoOnboardingPage() {
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => canViewSeoHub(staff));
  const [customers, setCustomers] = useState<Array<{ id: string; name: string }>>([]);
  const [customersLoading, setCustomersLoading] = useState(false);
  const [customersError, setCustomersError] = useState('');
  const [templates, setTemplates] = useState<Array<{ code: string; name: string; group: string }>>([]);
  const [templatesError, setTemplatesError] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [projectName, setProjectName] = useState('');
  const [clientQuery, setClientQuery] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientLabel, setClientLabel] = useState('');
  const [clientHits, setClientHits] = useState<Array<{ id: string; code: string; name: string }>>([]);
  const [domain, setDomain] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [urlPattern, setUrlPattern] = useState('');
  const [sitemapUrl, setSitemapUrl] = useState('');
  const [gscProperty, setGscProperty] = useState('');
  const [industry, setIndustry] = useState('');
  const [keywords, setKeywords] = useState('');
  const [competitors, setCompetitors] = useState('');
  const [brand, setBrand] = useState('');
  const [legalName, setLegalName] = useState('');
  const [sameAs, setSameAs] = useState('');
  const [faq, setFaq] = useState('');
  const [tracked, setTracked] = useState('');
  const [prompts, setPrompts] = useState<PromptDraft[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [siteId, setSiteId] = useState('');
  const [testCode, setTestCode] = useState('');
  const [runs, setRuns] = useState<SeoTestRun[]>([]);
  const [message, setMessage] = useState('');
  const [formError, setFormError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [previewErrors, setPreviewErrors] = useState<Array<{ sheet: string; row: number; message: string }>>([]);
  const approver = isAutomationApprover(user);
  const workerOn = isAutomationWorkerEnabled(user);

  useEffect(() => {
    if (!token) return;
    setCustomersLoading(true);
    setCustomersError('');
    void searchSeoCustomers(token)
      .then((out) => setCustomers(out.data))
      .catch((err: unknown) => {
        setCustomers([]);
        setCustomersError(err instanceof Error ? err.message : 'Không tải được khách hàng CRM.');
      })
      .finally(() => setCustomersLoading(false));
    void fetchSeoAgentTemplates(token)
      .then((out) => {
        setTemplates(out.data);
        setTemplatesError('');
      })
      .catch((err: unknown) => {
        setTemplates([]);
        setTemplatesError(err instanceof Error ? err.message : 'Không tải được workflow.');
      });
  }, [token]);

  useEffect(() => {
    if (!token || clientLabel) {
      setClientHits([]);
      return;
    }
    const term = clientQuery.trim();
    if (term.length < 1) {
      setClientHits([]);
      return;
    }
    const timer = window.setTimeout(() => {
      void searchSeoClients(token, term)
        .then((out) => setClientHits(out.data))
        .catch(() => setClientHits([]));
    }, 300);
    return () => window.clearTimeout(timer);
  }, [token, clientQuery, clientLabel]);

  const reloadPrompts = async (id: string) => {
    if (!token) return;
    const out = await fetchSeoPrompts(token, id);
    setPrompts(out.data.map((row) => ({
      id: row.id,
      industry: row.industry,
      intent: row.intent,
      promptText: row.prompt_text,
      priority: row.priority,
    })));
  };

  const loadPrompts = async () => {
    if (!token || !industry) {
      setFormError('Nhập ngành trước khi nạp prompt GEO.');
      return;
    }
    const out = await fetchSeoPromptCatalog(token, industry);
    setPrompts(out.data.map((row) => ({
      industry: row.industry,
      intent: row.intent,
      promptText: row.promptText,
      priority: row.priority,
    })));
    setMessage(`Đã nạp ${out.data.length} prompt mẫu ngành ${industry}. Chúng được lưu khi gửi khởi tạo.`);
    setFormError('');
  };

  const persistPrompt = async (index: number) => {
    const row = prompts[index];
    if (!row || !token) return;
    if (!siteId) {
      setMessage('Prompt được giữ trên form và lưu khi gửi khởi tạo.');
      return;
    }
    await saveSeoPrompt(token, siteId, {
      prompt_text: row.promptText,
      industry: row.industry,
      intent: row.intent,
      priority: row.priority,
    }, row.id);
    await reloadPrompts(siteId);
    setMessage('Đã lưu prompt GEO.');
  };

  const removePrompt = async (index: number) => {
    const row = prompts[index];
    if (!row) return;
    if (row.id && token && siteId) {
      await deleteSeoPrompt(token, siteId, row.id);
      await reloadPrompts(siteId);
    } else {
      setPrompts((current) => current.filter((_, item) => item !== index));
    }
  };

  const submit = async () => {
    if (!token) return;
    setSubmitting(true);
    setFormError('');
    try {
      const body = {
        customerId,
        customerName: customers.find((row) => row.id === customerId)?.name || '',
        clientId: clientId || clientQuery.trim() || null,
        projectId: null,
        projectName: projectName || domain,
        domain,
        baseUrl: baseUrl || (domain ? `https://${domain}` : ''),
        urlPattern: urlPattern.trim() || null,
        sitemapUrl: sitemapUrl || null,
        gscProperty: gscProperty || null,
        industry: industry || null,
        language: 'vi',
        market: 'VN',
        competitors: competitors.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => ({ name: line, domain: line, aliases: [] })),
        seeds: keywords.split('\n').map((line) => line.trim()).filter(Boolean).map((keyword) => ({ industry, keyword, source: 'manual', active: true })),
        brandNames: brand.split(',').map((item) => item.trim()).filter(Boolean),
        entity: {
          orgType: 'Organization',
          legalName: legalName || brand,
          alternateNames: [],
          logoUrl: null,
          sameAs: sameAs.split(/\s+/).filter((item) => item.startsWith('http')),
          addressCountry: 'VN',
          faq: faq.split('\n').map((line) => line.split('|')).filter((pair) => pair[0] && pair[1]).map(([q, a]) => ({ q: q.trim(), a: a.trim() })),
          faqPageUrl: null,
        },
        tracked: tracked.split('\n').map((line) => line.trim()).filter(Boolean).map((keyword) => ({
          keyword, targetUrl: null, locationCode: 2704, languageCode: 'vi', device: 'desktop' as const, depth: 30, priority: 2, active: true,
        })),
        prompts: prompts.filter((row) => row.promptText.trim()).map((row) => ({
          industry: row.industry,
          intent: row.intent,
          promptText: row.promptText.trim(),
          priority: row.priority,
        })),
        workflows: selected,
      };
      const out = await saveSeoOnboarding(token, body);
      setSiteId(out.data.siteId);
      await reloadPrompts(out.data.siteId);
      const listed = await fetchSeoTestRuns(token, out.data.siteId);
      setRuns(listed.data);
      setMessage(`Đã tạo dự án ${out.data.siteId}. Workflow ở trạng thái ${out.data.status}. Website không bị sửa.`);
    } catch (err) {
      setFormError(clientErrorText(err));
    } finally {
      setSubmitting(false);
    }
  };

  const onFile = async (file: File) => {
    if (!token) return;
    setFormError('');
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = '';
    bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
    const encoded = btoa(binary);
    const preview = await previewSeoImport(token, encoded);
    setPreviewErrors(preview.data.errors);
    if (preview.data.errors.length || !preview.data.bundle) {
      setMessage('File chưa hợp lệ. Xem lỗi bên dưới. Chưa ghi vào CRM.');
      return;
    }
    try {
      const committed = await commitSeoImport(token, encoded);
      setSiteId(committed.data.siteId);
      await reloadPrompts(committed.data.siteId);
      setMessage(`Đã nhập. Workflow ở trạng thái ${committed.data.status}. Prompt GEO nằm trong file được lưu theo site.`);
    } catch (err) {
      setFormError(clientErrorText(err));
    }
  };

  const runTest = async () => {
    if (!token || !siteId || !testCode) return;
    setFormError('');
    try {
      const out = await startSeoTestRun(token, siteId, testCode);
      const listed = await fetchSeoTestRuns(token, siteId);
      setRuns(listed.data);
      setMessage(out.data.message);
    } catch (err) {
      setFormError(clientErrorText(err));
    }
  };

  return (
    <SeoPageShell user={user} onLogout={logout} title="Khởi tạo triển khai SEO/GEO" subtitle="Chọn khách hàng, cấu hình site, tạo workflow bản nháp">
      <div className={styles.page}>
        <div className={styles.actions}>
          <Link className="btn" href="/seo/agent">← SEO Agent</Link>
          {token ? (
            <button type="button" className="btn" onClick={() => void downloadSeoFile(token, '/api/v1/seo-agent/import/template.xlsx', 'mau-dau-vao-seo-geo.xlsx')}>
              ⇩ Tải mẫu Excel đầu vào
            </button>
          ) : null}
        </div>
        {loading ? <p className={styles.hint}>Đang tải phiên đăng nhập…</p> : null}
        {error ? <p className={styles.errors}>{error}</p> : null}
        <AutomationWorkerNotice enabled={workerOn} />
        {message ? <p className={styles.note}>{message}</p> : null}
        {formError ? <p className={styles.errors}>{formError}</p> : null}
        <div className={styles.grid}>
          <div className={styles.card}>
            <h2>Khách hàng & dự án</h2>
            <label className={styles.field}>Khách hàng CRM *
              {customersLoading ? <span className={styles.hint}>Đang tải khách hàng…</span> : null}
              {customersError ? <span className={styles.errors}>{customersError}</span> : null}
              <select value={customerId} onChange={(event) => setCustomerId(event.target.value)} disabled={customersLoading || Boolean(customersError)}>
                <option value="">{customers.length ? 'Chọn khách hàng CRM' : 'Chưa có khách hàng CRM'}</option>
                {customers.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
              </select>
            </label>
            {!customersLoading && !customersError && customers.length === 0 ? (
              <p className={styles.hint}>Danh sách khách hàng trống. Thêm khách trên CRM rồi tải lại trang.</p>
            ) : null}
            <label className={styles.field}>Dự án *
              <input value={projectName} onChange={(event) => setProjectName(event.target.value)} placeholder="Tên dự án" />
            </label>
            <label className={styles.field}>Client *
              <input
                value={clientLabel || clientQuery}
                placeholder="Gõ mã hoặc tên, ví dụ ptt"
                onChange={(event) => {
                  setClientLabel('');
                  setClientId('');
                  setClientQuery(event.target.value);
                }}
              />
            </label>
            {clientLabel ? <p className={styles.hint}>Đã chọn {clientLabel}. Form gửi UUID của client này.</p> : null}
            {clientHits.length ? (
              <ul className={styles.clientHits}>
                {clientHits.map((hit) => (
                  <li key={hit.id}>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setClientId(hit.id);
                        setClientLabel(`${hit.code} · ${hit.name}`);
                        setClientQuery('');
                        setClientHits([]);
                      }}
                    >
                      {hit.code} · {hit.name}
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            <label className={styles.field}>Website / domain *
              <input value={domain} onChange={(event) => setDomain(event.target.value)} placeholder="pttstore.com" />
            </label>
            <label className={styles.field}>base_url
              <input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="https://pttstore.com" />
            </label>
            <label className={styles.field}>URL pattern
              <input value={urlPattern} onChange={(event) => setUrlPattern(event.target.value)} placeholder="Để trống nếu site chưa có mẫu URL" />
            </label>
            <label className={styles.field}>Ngành
              <input value={industry} onChange={(event) => setIndustry(event.target.value)} placeholder="spa" />
            </label>
            <button type="button" className="btn" onClick={() => void loadPrompts()}>Nạp prompt GEO mẫu theo ngành</button>
            {prompts.length === 0 ? <p className={styles.hint}>Chưa có prompt GEO. Nạp mẫu theo ngành hoặc nhập từ Excel.</p> : (
              <ul className={styles.promptList}>
                {prompts.map((row, index) => (
                  <li key={row.id || `${row.promptText}-${index}`} className={styles.promptRow}>
                    <input
                      value={row.promptText}
                      aria-label={`Prompt ${index + 1}`}
                      onChange={(event) => setPrompts((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, promptText: event.target.value } : item))}
                    />
                    <button type="button" className="btn" onClick={() => void persistPrompt(index)}>Lưu</button>
                    <button type="button" className="btn" onClick={() => void removePrompt(index)}>Xóa</button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className={styles.card}>
            <h2>Nguồn dữ liệu</h2>
            <label className={styles.field}>GSC property
              <input value={gscProperty} onChange={(event) => setGscProperty(event.target.value)} placeholder="sc-domain:pttstore.com" />
            </label>
            <label className={styles.field}>Sitemap URL
              <input value={sitemapUrl} onChange={(event) => setSitemapUrl(event.target.value)} />
            </label>
            <label className={styles.field}>Đối thủ (mỗi dòng một domain)
              <textarea rows={3} value={competitors} onChange={(event) => setCompetitors(event.target.value)} />
            </label>
            <label className={styles.field}>Từ khoá gốc
              <textarea rows={4} value={keywords} onChange={(event) => setKeywords(event.target.value)} />
            </label>
            <label className={styles.field}>Thương hiệu
              <input value={brand} onChange={(event) => setBrand(event.target.value)} />
            </label>
            <label className={styles.field}>Tên pháp nhân
              <input value={legalName} onChange={(event) => setLegalName(event.target.value)} />
            </label>
            <label className={styles.field}>sameAs (URL, cách nhau bởi khoảng trắng)
              <textarea rows={2} value={sameAs} onChange={(event) => setSameAs(event.target.value)} />
            </label>
            <label className={styles.field}>FAQ (mỗi dòng: câu hỏi | câu trả lời)
              <textarea rows={3} value={faq} onChange={(event) => setFaq(event.target.value)} />
            </label>
            <label className={styles.field}>Từ khoá theo dõi (WF15 · location 2704 · vi · desktop)
              <textarea rows={3} value={tracked} onChange={(event) => setTracked(event.target.value)} />
            </label>
            <label className={styles.field}>⇧ Nhập từ Excel
              <input type="file" accept=".xlsx" onChange={(event) => { const file = event.target.files?.[0]; if (file) void onFile(file); }} />
            </label>
            {previewErrors.length ? (
              <ul className={styles.errors}>
                {previewErrors.map((item, index) => <li key={index}>{item.sheet} dòng {item.row}: {item.message}</li>)}
              </ul>
            ) : null}
          </div>
        </div>
        <div className={styles.card}>
          <h2>Workflow</h2>
          <p className={styles.sub}>Bật ở đây nghĩa là tạo bản nháp. Kích hoạt vẫn cần CEO hoặc Marketing Leader.</p>
          {templatesError ? <p className={styles.errors}>{templatesError}</p> : null}
          {!templatesError && templates.length === 0 ? <p className={styles.hint}>Chưa có workflow. Tải lại trang nếu danh sách trống.</p> : null}
          {['Thu thập & audit', 'Theo dõi & GEO', 'Báo cáo & điều phối', 'Đề xuất nội dung'].map((group) => (
            <div key={group}>
              <h3>{group}</h3>
              {templates.filter((item) => item.group === group).map((item) => (
                <label key={item.code} className={styles.wfOption}>
                  <input
                    type="checkbox"
                    checked={selected.includes(item.code)}
                    onChange={(event) => setSelected((current) => event.target.checked ? [...current, item.code] : current.filter((code) => code !== item.code))}
                  />
                  <span className={styles.codeBadge}>{item.code}</span>
                  <span>{seoTemplateDisplayName(item.code, item.name)}</span>
                </label>
              ))}
            </div>
          ))}
          <p>Người duyệt: CEO / Marketing Leader. Kênh nhận: CRM – mục SEO Agent.</p>
          <button type="button" className="btn btn-primary" disabled={submitting} onClick={() => void submit()}>
            {submitting ? 'Đang gửi…' : 'Gửi khởi tạo →'}
          </button>
          <h3>Chạy thử</h3>
          <p className={styles.hint}>Chạy một workflow của site này ở chế độ thử. Không gọi API trả phí và không sửa website.</p>
          {!siteId ? <p className={styles.hint}>Gửi khởi tạo trước. Nút chạy thử dùng site vừa tạo.</p> : null}
          {!approver ? <p className={styles.hint}>Chỉ CEO hoặc Marketing Leader được chạy thử.</p> : null}
          <label className={styles.field}>Workflow
            <select value={testCode} onChange={(event) => setTestCode(event.target.value)}>
              <option value="">Chọn workflow</option>
              {templates.map((item) => <option key={item.code} value={item.code}>{item.code} · {seoTemplateDisplayName(item.code, item.name)}</option>)}
            </select>
          </label>
          <button type="button" className="btn" disabled={!approver || !siteId || !testCode} onClick={() => void runTest()}>Chạy thử</button>
          {runs.length === 0 ? <p className={styles.hint}>Chưa có lần chạy thử.</p> : (
            <ul className={styles.runList}>
              {runs.map((run) => (
                <li key={run.id} className={styles.runItem}>
                  <span className={styles.codeBadge}>{run.workflow_code}</span>{' '}
                  <span className={runStatusClass(run.status)}>{runStatusLabel(run.status)}</span>
                  <p className={styles.hint}>{run.message}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </SeoPageShell>
  );
}
