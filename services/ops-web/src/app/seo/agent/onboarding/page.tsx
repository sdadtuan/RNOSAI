'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import { SeoPageShell } from '@/components/seo';
import { SeoScopeBar, type ScopeValue } from '@/components/seo-agent/SeoScopeBar';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { ApiError } from '@/lib/api';
import { isAutomationApprover, isAutomationWorkerEnabled } from '@/lib/automation-approver';
import { canViewSeoHub, isSeoApprover } from '@/lib/seo/caps';
import { avatarCode } from '@/lib/seo/vi-format';
import { seoTemplateDisplayName } from '@/lib/seo-template-label';
import { onboardingProjectMessage } from './project-required';
import { countValidTrackedKeywords, mergeGeoPrompts, unknownIndustryPromptNotice } from '@/lib/seo-uat-batch1';
import { seoScopedHref } from '@/lib/seo-uat-batch3';
import { seoStatusLabelVi } from '@/lib/seo-uat-batch5-5';
import { competitorsFormText, pickExistingOnboardingSite, sameAsProfileError } from '@/lib/seo-uat-consolidated';
import {
  createSeoProject,
  deleteSeoPrompt,
  downloadSeoFile,
  fetchSeoAgentSites,
  fetchSeoAgentTemplates,
  fetchSeoBudgetPreview,
  fetchSeoKeywords,
  fetchSeoProjects,
  fetchSeoSiteStore,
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
  rowKey: string;
  id?: string;
  industry: string | null;
  intent: string | null;
  promptText: string;
  priority: number;
}

interface TrackedRow {
  rowKey: string;
  keyword: string;
  targetUrl: string;
  device: 'desktop' | 'mobile';
  depth: number;
  priority: number;
}

const GROUPS: Array<[string, string]> = [
  ['Thu thập & audit', 'Thu thập & audit'],
  ['Theo dõi & GEO', 'Theo dõi & GEO'],
  ['Báo cáo & điều phối', 'Báo cáo & điều phối'],
  ['Đề xuất nội dung', 'Nội dung & tối ưu'],
];
const PAGE_SIZE = 3;

let draftRowSeq = 0;
/** React key for an editable row, fixed when the row is created so typing never remounts its inputs. */
function newRowKey(): string {
  draftRowSeq += 1;
  return `row-${draftRowSeq}`;
}

function clientErrorText(err: unknown): string {
  const status = err instanceof ApiError ? err.status : 0;
  const code = err instanceof Error ? err.message : '';
  if (status === 422 || code.includes('client_not_found')) return 'Không tìm thấy client. Nhập đúng mã (ví dụ ptt) hoặc chọn client có sẵn.';
  if (code.includes('invalid_domain')) return 'Domain không hợp lệ.';
  if (status === 409 && code.includes('prompt')) return 'Prompt này đã có trên site.';
  if (status === 409 && code.includes('site_domain')) return 'Domain này đã gắn với khách hàng CRM. Không tạo thêm site.';
  if (status === 409 || code.includes('client_ambiguous')) return 'Mã client trùng nhiều dòng. Chọn đúng một client trong danh sách.';
  if (status === 400 || code.includes('invalid_client_id') || code.includes('invalid_uuid')) return 'UUID không đúng định dạng.';
  if (status === 401 || status === 403 || code.includes('approver_required')) return 'Chỉ CEO hoặc Marketing Leader được sửa trần. CEO, Marketing Leader hoặc Account Manager được kiểm tra điều kiện chạy.';
  return err instanceof Error && err.message ? err.message : 'Không lưu được. Thử lại.';
}

function runLabel(status: string): string {
  if (status === 'dry_run') return 'Đủ điều kiện chạy';
  if (status === 'waiting_budget') return 'Thiếu trần ngân sách';
  if (status === 'worker_disabled') return 'Worker tắt';
  return status;
}

function SeoOnboardingPage() {
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => canViewSeoHub(staff));
  const router = useRouter();
  const searchParams = useSearchParams();
  const fileRef = useRef<HTMLInputElement>(null);
  const [customerQuery, setCustomerQuery] = useState('');
  const [customerOpen, setCustomerOpen] = useState(false);
  const [customerId, setCustomerId] = useState('');
  const [customerLabel, setCustomerLabel] = useState('');
  const [customerHits, setCustomerHits] = useState<Array<{ id: string; name: string; code: string | null }>>([]);
  const [customerCode, setCustomerCode] = useState<string | null>(null);
  const [customersLoading, setCustomersLoading] = useState(false);
  const [customersError, setCustomersError] = useState('');
  const [projects, setProjects] = useState<Array<{ id: string; name: string; status: string }>>([]);
  const [projectMeta, setProjectMeta] = useState<{ available: boolean; projectCount: number; tier: string | null }>({ available: false, projectCount: 0, tier: null });
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsError, setProjectsError] = useState('');
  const [projectPick, setProjectPick] = useState(() => searchParams.get('project_id') ?? '');
  const [projectName, setProjectName] = useState('');
  const [newProject, setNewProject] = useState(false);
  const [templates, setTemplates] = useState<Array<{ code: string; name: string; group: string }>>([]);
  const [templatesError, setTemplatesError] = useState('');
  const [templatesLoading, setTemplatesLoading] = useState(false);
  const [clientQuery, setClientQuery] = useState('');
  const [clientOpen, setClientOpen] = useState(false);
  const [clientLoading, setClientLoading] = useState(false);
  const [clientId, setClientId] = useState('');
  const [clientLabel, setClientLabel] = useState('');
  const [clientHits, setClientHits] = useState<Array<{ id: string; code: string; name: string }>>([]);
  const [domain, setDomain] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [urlPattern, setUrlPattern] = useState('');
  const [sitemapUrl, setSitemapUrl] = useState('');
  const [gscProperty, setGscProperty] = useState('');
  const [industry, setIndustry] = useState('');
  const [language, setLanguage] = useState('vi');
  const [market, setMarket] = useState('VN');
  const [keywords, setKeywords] = useState('');
  const [competitors, setCompetitors] = useState('');
  const [brand, setBrand] = useState('');
  const [sameAsInput, setSameAsInput] = useState('');
  const [sameAs, setSameAs] = useState<string[]>([]);
  const [faq, setFaq] = useState('');
  const [tracked, setTracked] = useState<TrackedRow[]>([]);
  const [trackedPage, setTrackedPage] = useState(0);
  const [prompts, setPrompts] = useState<PromptDraft[]>([]);
  const [promptError, setPromptError] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [aiCap, setAiCap] = useState('');
  const [dfsCap, setDfsCap] = useState('');
  const [loadedAi, setLoadedAi] = useState('');
  const [loadedDfs, setLoadedDfs] = useState('');
  const [budgetError, setBudgetError] = useState('');
  const [warning, setWarning] = useState('');
  const [channel] = useState<'crm' | 'pdf'>('crm');
  const [siteId, setSiteId] = useState('');
  const [savedDomain, setSavedDomain] = useState('');
  const [testCode, setTestCode] = useState('');
  const [runs, setRuns] = useState<SeoTestRun[]>([]);
  const [imported, setImported] = useState(false);
  const [message, setMessage] = useState('');
  const [formError, setFormError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [siteConfigLoading, setSiteConfigLoading] = useState(false);
  const [previewErrors, setPreviewErrors] = useState<Array<{ sheet: string; row: number; message: string }>>([]);
  const [importBundles, setImportBundles] = useState<Array<Record<string, unknown>>>([]);
  const approver = isSeoApprover(user);
  // The caps here are the global automation caps, so only CEO / MKL edit them.
  const capEditor = isAutomationApprover(user);
  const position = String(user?.position_code ?? '').trim().toLowerCase();
  const canPreviewBudget = approver || position === 'super-admin' || position === 'super_admin';
  const workerOn = isAutomationWorkerEnabled(user);
  const keywordLines = keywords.split('\n').map((line) => line.trim()).filter(Boolean);
  const faqCount = faq.split('\n').map((line) => line.trim()).filter((line) => line.includes('|')).length;
  const capNumber = aiCap.trim() === '' ? null : Number(aiCap.replace(',', '.'));
  const dfsNumber = dfsCap.trim() === '' ? null : Number(dfsCap.replace(',', '.'));
  const dailyText = aiCap.trim() ? `${aiCap} USD/ngày` : 'chưa có trần';

  useEffect(() => {
    if (!token) return;
    setTemplatesLoading(true);
    void fetchSeoAgentTemplates(token)
      .then((out) => { setTemplates(out.data); setTemplatesError(''); })
      .catch((err: unknown) => { setTemplates([]); setTemplatesError(err instanceof Error ? err.message : 'Không tải được workflow.'); })
      .finally(() => setTemplatesLoading(false));
  }, [token]);

  useEffect(() => {
    if (!token || !canPreviewBudget) return;
    void fetchSeoBudgetPreview(token)
      .then((out) => {
        const ai = out.data.ai_daily_cap_usd == null ? '' : String(out.data.ai_daily_cap_usd);
        const dfs = out.data.dataforseo_daily_cap_usd == null ? '' : String(out.data.dataforseo_daily_cap_usd);
        setAiCap(ai);
        setDfsCap(dfs);
        setLoadedAi(ai);
        setLoadedDfs(dfs);
        setBudgetError('');
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 403) return;
        setBudgetError(err instanceof Error ? err.message : 'Không tải được trần ngân sách.');
      });
  }, [token, canPreviewBudget]);

  useEffect(() => {
    if (!token || !customerOpen) return;
    setCustomersLoading(true);
    const timer = window.setTimeout(() => {
      void searchSeoCustomers(token, customerQuery.trim())
        .then((out) => { setCustomerHits(out.data.map((row) => ({ id: row.id, name: row.name, code: row.code ?? null }))); setCustomersError(''); })
        .catch((err: unknown) => { setCustomerHits([]); setCustomersError(err instanceof Error ? err.message : 'Không tải được khách hàng CRM.'); })
        .finally(() => setCustomersLoading(false));
    }, 300);
    return () => window.clearTimeout(timer);
  }, [token, customerQuery, customerOpen]);

  useEffect(() => {
    if (!token || !clientOpen) { setClientHits([]); setClientLoading(false); return; }
    const term = clientQuery.trim();
    if (!term) { setClientHits([]); setClientLoading(false); return; }
    setClientLoading(true);
    const timer = window.setTimeout(() => {
      void searchSeoClients(token, term)
        .then((out) => setClientHits(out.data))
        .catch(() => setClientHits([]))
        .finally(() => setClientLoading(false));
    }, 300);
    return () => window.clearTimeout(timer);
  }, [token, clientQuery, clientOpen]);

  useEffect(() => {
    const id = searchParams.get('customer_id');
    if (!id || customerId) return;
    setCustomerId(id);
    setCustomerLabel(searchParams.get('customer_name') ?? '');
    setCustomerCode(searchParams.get('customer_code'));
    const projectId = searchParams.get('project_id') ?? '';
    setProjectPick(projectId);
    setProjectName(searchParams.get('project_name') ?? '');
  }, [searchParams, customerId]);

  useEffect(() => {
    if (!token || !customerId) { setProjects([]); return; }
    setProjectsLoading(true);
    setProjectsError('');
    void fetchSeoProjects(token, customerId)
      .then((out) => {
        setProjects(out.data.projects);
        setProjectMeta({ available: out.data.available, projectCount: out.data.projectCount, tier: out.data.tier });
      })
      .catch((err: unknown) => { setProjects([]); setProjectsError(err instanceof Error ? err.message : 'Không tải được dự án.'); })
      .finally(() => setProjectsLoading(false));
  }, [token, customerId]);

  useEffect(() => {
    if (!token || !customerId || imported) {
      setSiteConfigLoading(false);
      return;
    }
    let cancelled = false;
    setSiteConfigLoading(true);
    setSiteId('');
    void fetchSeoAgentSites(token).then(async (out) => {
      const site = pickExistingOnboardingSite(out.data ?? [], {
        customerId,
        projectId: projectPick || searchParams.get('project_id'),
        siteId: searchParams.get('site_id'),
      });
      if (!site?.id) return;
      const store = await fetchSeoSiteStore(token, String(site.id));
      if (cancelled) return;
      const data = store.data ?? {};
      const siteRow = (data.site && typeof data.site === 'object' ? data.site : site) as Record<string, unknown>;
      setSiteId(String(siteRow.id ?? site.id));
      setSavedDomain(String(siteRow.domain ?? ''));
      if (siteRow.domain) setDomain(String(siteRow.domain));
      if (siteRow.base_url) setBaseUrl(String(siteRow.base_url));
      if (siteRow.sitemap_url) setSitemapUrl(String(siteRow.sitemap_url));
      if (siteRow.gsc_property) setGscProperty(String(siteRow.gsc_property));
      if (siteRow.industry) setIndustry(String(siteRow.industry));
      if (siteRow.language_code) setLanguage(String(siteRow.language_code));
      if (siteRow.market_code) setMarket(String(siteRow.market_code));
      if (siteRow.project_name) setProjectName(String(siteRow.project_name));
      if (siteRow.url_pattern) setUrlPattern(String(siteRow.url_pattern));
      setCompetitors(competitorsFormText(siteRow.competitors ?? site.competitors));
      const seeds = Array.isArray(data.seeds) ? data.seeds as Array<{ keyword?: string }> : [];
      if (seeds.length) setKeywords(seeds.map((row) => row.keyword || '').filter(Boolean).join('\n'));
      const entity = data.entity && typeof data.entity === 'object' ? data.entity as { same_as?: string[]; legal_name?: string; faq?: Array<{ q?: string; a?: string }> } : null;
      if (entity?.same_as) setSameAs(entity.same_as);
      if (entity?.legal_name) setBrand(entity.legal_name);
      if (entity?.faq) setFaq(entity.faq.map((row) => `${row.q || ''} | ${row.a || ''}`).join('\n'));
      const trackedRows = Array.isArray(data.rankKeywords) ? data.rankKeywords as Array<{ keyword?: string; target_url?: string; device?: string; depth?: number; priority?: number }> : [];
      if (trackedRows.length) {
        setTracked(trackedRows.map((row) => ({
          rowKey: newRowKey(),
          keyword: row.keyword || '',
          targetUrl: row.target_url || '',
          device: row.device === 'mobile' ? 'mobile' as const : 'desktop' as const,
          depth: row.depth || 30,
          priority: row.priority || 2,
        })));
      }
      const promptRows = Array.isArray(data.prompts) ? data.prompts as Array<{ id?: string; prompt_text?: string; industry?: string | null; intent?: string | null; priority?: number }> : [];
      if (promptRows.length) {
        setPrompts(promptRows.map((row) => ({ rowKey: newRowKey(), id: row.id, industry: row.industry ?? null, intent: row.intent ?? null, promptText: row.prompt_text || '', priority: row.priority || 1 })));
      }
      setMessage('Đã tải cấu hình dự án hiện có.');
    }).catch(() => undefined).finally(() => {
      if (!cancelled) setSiteConfigLoading(false);
    });
    return () => { cancelled = true; };
  }, [token, customerId, imported, projectPick, searchParams]);

  const reloadPrompts = async (id: string) => {
    if (!token) return;
    const out = await fetchSeoPrompts(token, id);
    setPrompts(out.data.map((row) => ({ rowKey: newRowKey(), id: row.id, industry: row.industry, intent: row.intent, promptText: row.prompt_text, priority: row.priority })));
  };

  const loadPrompts = async () => {
    if (!token || !industry.trim()) { setPromptError('Nhập ngành trước khi nạp prompt GEO.'); return; }
    try {
      const out = await fetchSeoPromptCatalog(token, industry.trim());
      const loaded = out.data.map((row) => ({ rowKey: newRowKey(), industry: row.industry, intent: row.intent, promptText: row.promptText, priority: row.priority }));
      if (!loaded.length) {
        setPromptError(unknownIndustryPromptNotice(industry, 0));
        setMessage('');
        return;
      }
      setPrompts((current) => mergeGeoPrompts(current, loaded));
      setPromptError('');
      setMessage(`Đã nạp ${loaded.length} prompt mẫu. Prompt trùng nội dung được giữ nguyên. Chúng được lưu khi bấm Lưu nháp hoặc Gửi khởi tạo.`);
    } catch (err) { setPromptError(clientErrorText(err)); }
  };

  const persistPrompt = async (index: number) => {
    const row = prompts[index];
    if (!row || !token) return;
    try {
      if (!siteId) { setMessage('Prompt được giữ trên form và lưu cùng site.'); return; }
      await saveSeoPrompt(token, siteId, { prompt_text: row.promptText, industry: row.industry, intent: row.intent, priority: row.priority }, row.id);
      await reloadPrompts(siteId);
      setPromptError('');
      setMessage('Đã lưu prompt GEO.');
    } catch (err) { setPromptError(clientErrorText(err)); }
  };

  const removePrompt = async (index: number) => {
    const row = prompts[index];
    if (!row) return;
    try {
      if (row.id && token && siteId) { await deleteSeoPrompt(token, siteId, row.id); await reloadPrompts(siteId); }
      else setPrompts((current) => current.filter((_, item) => item !== index));
      setPromptError('');
    } catch (err) { setPromptError(clientErrorText(err)); }
  };

  const body = (instantiateWorkflows: boolean) => ({
    customerId,
    siteId: siteId || null,
    confirmDomainChange: false,
    customerName: customerLabel,
    clientId: clientId || clientQuery.trim() || null,
    projectId: null,
    seoProjectId: projectPick || null,
    projectName: projectName.trim(),
    domain,
    baseUrl: baseUrl || (domain ? `https://${domain}` : ''),
    urlPattern: urlPattern.trim() || null,
    sitemapUrl: sitemapUrl || null,
    gscProperty: gscProperty || null,
    industry: industry || null,
    language,
    market,
    channel,
    instantiateWorkflows,
    aiDailyCapUsd: capEditor && aiCap.trim() !== loadedAi && aiCap.trim() !== '' ? capNumber : null,
    dataforseoDailyCapUsd: capEditor && dfsCap.trim() !== loadedDfs && dfsCap.trim() !== '' ? dfsNumber : null,
    competitors: competitors.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => ({ name: line, domain: line, aliases: [] as string[] })),
    seeds: keywordLines.map((keyword) => ({ industry, keyword, source: 'manual', active: true })),
    brandNames: brand.split(',').map((item) => item.trim()).filter(Boolean),
    entity: {
      orgType: 'Organization',
      legalName: brand,
      alternateNames: [],
      logoUrl: null,
      sameAs,
      addressCountry: market,
      faq: faq.split('\n').map((line) => line.split('|')).filter((pair) => pair[0] && pair[1]).map(([q, a]) => ({ q: q.trim(), a: a.trim() })),
      faqPageUrl: null,
    },
    tracked: tracked.filter((row) => row.keyword.trim()).map((row) => ({
      keyword: row.keyword.trim(), targetUrl: row.targetUrl || null, locationCode: 2704, languageCode: language, device: row.device, depth: row.depth, priority: row.priority, active: true,
    })),
    prompts: prompts.filter((row) => row.promptText.trim()).map((row) => ({ industry: row.industry, intent: row.intent, promptText: row.promptText.trim(), priority: row.priority })),
    workflows: instantiateWorkflows ? selected : [],
  });

  const projectError = onboardingProjectMessage(projectName, projectPick);

  const submit = async (instantiateWorkflows: boolean) => {
    if (siteConfigLoading) return;
    if (projectError) return;
    if (!token) return;
    if (!projectPick && !projectName.trim()) {
      setFormError('Chọn hoặc nhập tên dự án.');
      return;
    }
    if (capEditor && ((aiCap.trim() && !Number.isFinite(capNumber)) || (dfsCap.trim() && !Number.isFinite(dfsNumber)) || (capNumber != null && capNumber < 0) || (dfsNumber != null && dfsNumber < 0))) {
      setFormError('Trần phải là số không âm. Để trống nếu chưa cấu hình.');
      return;
    }
    setSubmitting(true);
    setFormError('');
    try {
      const payload = body(instantiateWorkflows);
      if (siteId && savedDomain && domain.trim() && domain.trim() !== savedDomain) {
        const warning = 'Đổi domain trên SEO Agent có thể ảnh hưởng kết nối GSC/GA4. Kết nối hiện tại được giữ nguyên. Tiếp tục lưu?';
        if (!window.confirm(warning)) {
          setSubmitting(false);
          return;
        }
        payload.confirmDomainChange = true;
      }
      const out = await saveSeoOnboarding(token, payload);
      setSiteId(out.data.siteId);
      setSavedDomain(domain.trim());
      const notes: string[] = [];
      try { await reloadPrompts(out.data.siteId); } catch { notes.push('Không tải lại được prompt.'); }
      try {
        const words = await fetchSeoKeywords(token, out.data.siteId);
        if (words.data.length) {
          setTracked(words.data.map((row) => ({ rowKey: newRowKey(), keyword: row.keyword, targetUrl: row.target_url || '', device: row.device === 'mobile' ? 'mobile' : 'desktop', depth: row.depth, priority: row.priority })));
        }
      } catch { notes.push('Không tải lại được từ khoá theo dõi.'); }
      try {
        const listed = await fetchSeoTestRuns(token, out.data.siteId);
        setRuns(listed.data);
      } catch { notes.push('Không tải lại được lần kiểm tra.'); }
      setWarning(notes.join(' '));
      setMessage(instantiateWorkflows
        ? `Đã gửi khởi tạo cho site ${out.data.siteId}. Workflow ở trạng thái nháp và vẫn tắt.`
        : `Đã lưu nháp cho site ${out.data.siteId}. Chưa tạo workflow.`);
    } catch (err) { setFormError(clientErrorText(err)); }
    finally { setSubmitting(false); }
  };

  const onFile = async (file: File) => {
    if (!token) return;
    setFormError('');
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = '';
    bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
    const encoded = btoa(binary);
    try {
      const preview = await previewSeoImport(token, encoded);
      setPreviewErrors(preview.data.errors);
      const bundles = preview.data.bundles?.length ? preview.data.bundles : preview.data.bundle ? [preview.data.bundle] : [];
      setImportBundles(bundles);
      if (!bundles.length) { setImported(false); setMessage(preview.data.errors[0]?.message || 'File chưa hợp lệ. Chưa ghi vào CRM.'); return; }
      setMessage(`Đã đọc ${bundles.length} dự án. Bấm “Đổ vào form” trên từng thẻ. Chưa ghi vào CRM.`);
    } catch (err) { setFormError(clientErrorText(err)); }
  };

  const applyImportBundle = (record: Record<string, unknown>) => {
    if (typeof record.customerId === 'string') setCustomerId(record.customerId);
    if (typeof record.customerName === 'string') setCustomerLabel(record.customerName);
    if (typeof record.domain === 'string') setDomain(record.domain);
    if (typeof record.projectName === 'string') setProjectName(record.projectName);
    if (typeof record.baseUrl === 'string') setBaseUrl(record.baseUrl);
    if (typeof record.sitemapUrl === 'string') setSitemapUrl(record.sitemapUrl);
    if (typeof record.gscProperty === 'string') setGscProperty(record.gscProperty);
    if (typeof record.industry === 'string') setIndustry(record.industry);
    if (typeof record.language === 'string') setLanguage(record.language);
    if (typeof record.market === 'string') setMarket(record.market);
    const seeds = Array.isArray(record.seeds) ? record.seeds as Array<{ keyword?: string }> : [];
    setKeywords(seeds.map((row) => row.keyword || '').filter(Boolean).join('\n'));
    const rivals = Array.isArray(record.competitors) ? record.competitors as Array<{ domain?: string }> : [];
    setCompetitors(rivals.map((row) => row.domain || '').filter(Boolean).join('\n'));
    const entity = record.entity && typeof record.entity === 'object' ? record.entity as { sameAs?: string[]; faq?: Array<{ q?: string; a?: string }>; legalName?: string } : {};
    setSameAs(entity.sameAs ?? []);
    if (entity.legalName) setBrand(entity.legalName);
    setFaq((entity.faq ?? []).map((row) => `${row.q || ''} | ${row.a || ''}`).join('\n'));
    const trackedRows = Array.isArray(record.tracked) ? record.tracked as Array<{ keyword?: string; targetUrl?: string; device?: string; depth?: number; priority?: number }> : [];
    setTracked(trackedRows.map((row) => ({ rowKey: newRowKey(), keyword: row.keyword || '', targetUrl: row.targetUrl || '', device: row.device === 'mobile' ? 'mobile' as const : 'desktop' as const, depth: row.depth || 30, priority: row.priority || 2 })));
    if (Array.isArray(record.workflows)) setSelected(record.workflows.map(String));
    const caps = Array.isArray(record.caps) ? record.caps as Array<{ provider?: string; dailyCapUsd?: number }> : [];
    const ai = caps.find((cap) => cap.provider === 'all' || cap.provider === 'openai');
    const dfs = caps.find((cap) => cap.provider === 'dataforseo');
    if (ai?.dailyCapUsd != null) setAiCap(String(ai.dailyCapUsd));
    if (dfs?.dailyCapUsd != null) setDfsCap(String(dfs.dailyCapUsd));
    setImported(true);
    setMessage(`Đã đổ “${String(record.projectName || record.domain || 'dự án')}” vào form. Bấm Gửi khởi tạo sau khi kiểm tra.`);
  };

  const addProject = async () => {
    if (!token || !customerId || !projectName.trim()) { setProjectsError('Nhập tên dự án.'); return; }
    if (!projectMeta.available) { setNewProject(false); setMessage('Bảng seo_projects chưa có. Tên dự án được lưu trên site khi gửi.'); return; }
    try {
      const out = await createSeoProject(token, customerId, projectName.trim());
      setProjects((current) => [...current, { id: out.data.id, name: out.data.name, status: 'active' }]);
      setProjectMeta((current) => ({ ...current, projectCount: current.projectCount + 1 }));
      setProjectPick(out.data.id);
      setProjectName(out.data.name);
      setNewProject(false);
      setProjectsError('');
    } catch (err) { setProjectsError(clientErrorText(err)); }
  };

  const runCheck = async () => {
    if (!token || !siteId || !testCode) return;
    setFormError('');
    try {
      const out = await startSeoTestRun(token, siteId, testCode);
      const listed = await fetchSeoTestRuns(token, siteId);
      setRuns(listed.data);
      setMessage(out.data.message);
    } catch (err) { setFormError(clientErrorText(err)); }
  };

  const projectReady = Boolean(projectPick || projectName.trim());
  const step1 = Boolean(customerId && projectReady && domain.trim());
  const step2 = keywordLines.length > 0 || prompts.length > 0 || Boolean(gscProperty || sitemapUrl || tracked.length);
  const step3 = selected.length > 0;
  const currentStep = !step1 ? 1 : !step2 ? 2 : !step3 ? 3 : 4;
  const scrollTo = (step: number) => document.getElementById(`onboard-step-${step}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const scopeValue: ScopeValue = { customerId, customerName: customerLabel, customerCode, projectId: projectPick, projectName };
  const applyScope = (next: ScopeValue) => {
    setCustomerId(next.customerId);
    setCustomerLabel(next.customerName);
    setCustomerCode(next.customerCode);
    setProjectPick(next.projectId);
    setProjectName(next.projectName);
    const query = new URLSearchParams(searchParams.toString());
    const write = (key: string, value: string | null) => { if (value) query.set(key, value); else query.delete(key); };
    write('customer_id', next.customerId);
    write('customer_name', next.customerName);
    write('customer_code', next.customerCode);
    write('project_id', next.projectId);
    write('project_name', next.projectName);
    const search = query.toString();
    router.replace(search ? `?${search}` : '?', { scroll: false });
  };
  const trackedSlice = tracked.slice(trackedPage * PAGE_SIZE, trackedPage * PAGE_SIZE + PAGE_SIZE);
  const validTrackedCount = countValidTrackedKeywords(tracked);
  const checks = [
    { ok: step1, text: step1 ? 'Khách hàng, client và domain đã có.' : 'Chưa đủ khách hàng, client hoặc domain.' },
    { ok: Boolean(gscProperty.trim()), text: gscProperty.trim() ? 'Đã có GSC property.' : 'Thiếu GSC property.' },
    { ok: validTrackedCount > 0, text: validTrackedCount ? `${validTrackedCount} từ khoá theo dõi.` : 'Chưa có từ khoá theo dõi.' },
    { ok: aiCap.trim() !== '' || dfsCap.trim() !== '', text: aiCap.trim() || dfsCap.trim() ? 'Đã nhập trần cho provider trả phí.' : 'Chưa có trần. Provider trả phí sẽ bị chặn.' },
    { ok: workerOn, text: workerOn ? 'Worker trên tiến trình API đang bật.' : 'Worker đang tắt. Kiểm tra điều kiện không xếp hàng.' },
  ];

  return (
    <SeoPageShell user={user} onLogout={logout} title="Khởi tạo triển khai" hideToolbar breadcrumb={[{ label: 'SEO / AEO', href: '/seo/hub' }, { label: 'SEO Agent', href: '/seo/agent' }, { label: 'Khởi tạo triển khai' }]} breadcrumbExtra={token ? <SeoScopeBar token={token} value={scopeValue} onChange={applyScope} projectCount={projectMeta.projectCount} tier={projectMeta.tier} /> : null}>
      <div className={styles.page}>
        <div className={styles.saHead}>
          <div>
            <h1>Khởi tạo triển khai SEO/GEO</h1>
            <p className={styles.sub}>Chọn khách hàng và dự án từ CRM, nhập dữ liệu đầu vào, chọn workflow. Workflow tạo ra ở trạng thái nháp và vẫn tắt.</p>
          </div>
          <div className={styles.actions}>
            <Link className="btn" href={seoScopedHref('/seo/agent', searchParams.toString())}>← SEO Agent</Link>
            <button type="button" className="btn" disabled={submitting || siteConfigLoading} onClick={() => void submit(false)}>{submitting ? 'Đang lưu…' : siteConfigLoading ? 'Đang tải…' : 'Lưu nháp'}</button>
            <button type="button" className="btn btn-primary" disabled={submitting || siteConfigLoading} onClick={() => void submit(true)}>{submitting ? 'Đang gửi…' : siteConfigLoading ? 'Đang tải…' : 'Gửi khởi tạo →'}</button>
          </div>
        </div>
        {loading ? <p className={styles.hint}>Đang tải phiên đăng nhập…</p> : null}
        {error ? <p className={styles.errors}>{error}</p> : null}
        {message ? <p className={styles.note}>{message}</p> : null}
        {warning ? <p className={styles.hint}>{warning}</p> : null}
        {formError ? <p className={styles.errors}>{formError}</p> : null}
        {budgetError ? <p className={styles.errors}>{budgetError}</p> : null}
        <div className="stepper" data-sa="stepper">
          {[1, 2, 3, 4].map((step, index) => {
            const done = step < currentStep;
            const current = step === currentStep;
            const titles = ['Khách hàng & dự án', 'Dữ liệu đầu vào', 'Workflow & ngân sách', 'Xác nhận'];
            const lines = [
              customerLabel ? `${customerLabel}${projectName ? ` · ${projectName}` : ''}` : 'Chọn khách hàng',
              'GSC, sitemap, từ khoá, đối thủ',
              `${selected.length}/${templates.length || 15} workflow · ${dailyText}`,
              'Kiểm tra và gửi khởi tạo',
            ];
            return (
              <span key={step} style={{ display: 'contents' }}>
                {index > 0 ? <div className={`stpline${step <= currentStep ? ' done' : ''}`} /> : null}
                <button type="button" className={`stp${done ? ' done' : ''}${current ? ' cur' : ''}`} data-sa={`step-${step}`} onClick={() => scrollTo(step)}>
                  <span className="num">{done ? '✓' : step}</span>
                  <div><b>{titles[index]}</b><small>{lines[index]}</small></div>
                </button>
              </span>
            );
          })}
        </div>

        <section id="onboard-step-1" className={styles.card}>
          <div className={styles.cardHead}><h2><span className={`${styles.num} ${step1 ? styles.numDone : styles.numOn}`}>1</span> Khách hàng & dự án</h2></div>
          <div className={styles.s1grid}>
            <div className={styles.field}>Khách hàng *
              <div className={styles.comboPop}>
                {customerOpen ? (
                  <input autoFocus role="combobox" aria-expanded={customerOpen} aria-controls="customer-list" aria-autocomplete="list" value={customerQuery} placeholder="Tìm khách hàng" onChange={(event) => setCustomerQuery(event.target.value)} onBlur={() => window.setTimeout(() => setCustomerOpen(false), 180)} onKeyDown={(event) => { if (event.key === 'Escape') setCustomerOpen(false); if (event.key === 'ArrowDown') { event.preventDefault(); document.getElementById('customer-option-0')?.focus(); } }} />
                ) : (
                  <button type="button" className={styles.comboClosed} aria-haspopup="listbox" aria-expanded={false} onClick={() => { setCustomerOpen(true); setCustomerQuery(''); }}>
                    <span className="av" data-sa="customer-avatar">{avatarCode(customerCode)}</span>
                    <span>{customerLabel || 'Chọn khách hàng'}</span>
                  </button>
                )}
                {customerOpen ? (
                  customersLoading ? <p className={styles.hint}>Đang tải…</p>
                    : customersError ? <p className={styles.errors}>{customersError}</p>
                      : customerHits.length === 0 ? <p className={styles.hint}>Không có khách hàng khớp.</p>
                        : <ul id="customer-list" role="listbox" className={styles.comboList}>{customerHits.map((hit, index) => (
                          <li key={hit.id} role="option" aria-selected={customerId === hit.id}><button id={`customer-option-${index}`} type="button" className={`combo-opt${customerId === hit.id ? ' sel' : ''}`} aria-selected={customerId === hit.id} onMouseDown={() => { setCustomerId(hit.id); setCustomerLabel(hit.name); setCustomerCode(hit.code); setCustomerOpen(false); setCustomerQuery(''); }} onKeyDown={(event) => { if (event.key === 'Escape') setCustomerOpen(false); if (event.key === 'ArrowDown') document.getElementById(`customer-option-${index + 1}`)?.focus(); if (event.key === 'ArrowUp') document.getElementById(`customer-option-${index - 1}`)?.focus(); }}><span className="av">{avatarCode(hit.code)}</span><span><b>{hit.name}</b><small className="combo-sub" data-sa="combo-sub">{[hit.code, customerId === hit.id && projectMeta.projectCount ? `${projectMeta.projectCount} dự án SEO` : '', customerId === hit.id && projectMeta.tier ? projectMeta.tier : ''].filter(Boolean).join(' · ')}</small></span></button></li>
                        ))}</ul>
                ) : null}
              </div>
              <label className={styles.field}>Client *
                <div className={styles.comboPop}>
                  {clientOpen ? (
                    <input autoFocus role="combobox" aria-expanded={clientOpen} aria-controls="client-list" aria-autocomplete="list" value={clientQuery} placeholder="Gõ mã, ví dụ ptt" onChange={(event) => { setClientQuery(event.target.value); setClientId(''); setClientLabel(''); }} onBlur={() => window.setTimeout(() => setClientOpen(false), 180)} onKeyDown={(event) => { if (event.key === 'Escape') setClientOpen(false); if (event.key === 'ArrowDown') { event.preventDefault(); document.getElementById('client-option-0')?.focus(); } }} />
                  ) : (
                    <button type="button" className={styles.comboClosed} aria-haspopup="listbox" aria-expanded={false} onClick={() => setClientOpen(true)}>
                      <span className={styles.avatar}>{(clientLabel || 'CL').slice(0, 3).toUpperCase()}</span>
                      <span>{clientLabel || 'Chọn client'}</span>
                    </button>
                  )}
                  {clientOpen && clientLoading ? <p className={styles.hint}>Đang tải client…</p> : null}
                  {clientOpen && !clientLoading && clientQuery.trim() && clientHits.length === 0 ? <p className={styles.hint}>Không có client khớp.</p> : null}
                  {clientOpen && clientHits.length ? (
                    <ul id="client-list" role="listbox" className={styles.comboList}>{clientHits.map((hit, index) => (
                      <li key={hit.id} role="option"><button id={`client-option-${index}`} type="button" className={styles.comboClosed} onMouseDown={() => { setClientId(hit.id); setClientLabel(`${hit.code} · ${hit.name}`); setClientOpen(false); setClientQuery(''); }} onKeyDown={(event) => { if (event.key === 'Escape') setClientOpen(false); if (event.key === 'ArrowDown') document.getElementById(`client-option-${index + 1}`)?.focus(); if (event.key === 'ArrowUp') document.getElementById(`client-option-${index - 1}`)?.focus(); }}><span className={styles.avatar}>{hit.code.slice(0, 3).toUpperCase()}</span>{hit.code} · {hit.name}</button></li>
                    ))}</ul>
                  ) : null}
                </div>
              </label>
              {clientLabel ? <span className={styles.hint}>Form gửi UUID của client này.</span> : null}
            </div>
            <label className={styles.field}>Dự án <span className="req">*</span>
              {projectsLoading ? <span className={styles.hint}>Đang tải dự án…</span> : null}
              {projectsError ? <span className={styles.errors}>{projectsError}</span> : null}
              {projectError ? <span className={styles.errors}>{projectError}</span> : null}
              <select aria-label="Dự án" value={projectPick} onChange={(event) => { const picked = projects.find((row) => row.id === event.target.value); setProjectPick(event.target.value); setProjectName(picked?.name || ''); setNewProject(false); }}>
                <option value="">{projects.length ? 'Chọn dự án' : 'Chưa có dự án'}</option>
                {projects.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
              </select>
              <ul className="scope-list" role="listbox" aria-label="Danh sách dự án" style={{ position: 'relative', maxHeight: 180 }}>
                {projects.map((row) => (
                  <li key={row.id}>
                    <button type="button" role="option" aria-selected={projectPick === row.id} className={`combo-opt${projectPick === row.id ? ' sel' : ''}`} onClick={() => { setProjectPick(row.id); setProjectName(row.name); }}>
                      <span><b>{row.name}</b><small className="combo-sub" data-sa="project-sub">{seoStatusLabelVi(row.status)}</small></span>
                    </button>
                  </li>
                ))}
              </ul>
              <button type="button" className="btn" onClick={() => setNewProject(true)}>＋ Tạo dự án mới</button>
              {newProject ? (
                <span className={styles.actions}>
                  <input value={projectName} placeholder="Tên dự án" onChange={(event) => setProjectName(event.target.value)} />
                  <button type="button" className="btn" onClick={() => void addProject()}>Tạo</button>
                </span>
              ) : null}
              {customerId && (projectMeta.projectCount || projectMeta.tier) ? <span className={styles.hint}>{projectMeta.projectCount} dự án SEO{projectMeta.tier ? ` · tier ${projectMeta.tier}` : ''}</span> : customerId ? <span className={styles.hint}>Chưa có số dự án hoặc tier.</span> : null}
            </label>
            <label className={styles.field}>Website / domain *<input value={domain} placeholder="pttstore.com" onChange={(event) => setDomain(event.target.value)} /></label>
            <label className={styles.field}>Ngành<input value={industry} placeholder="spa" onChange={(event) => setIndustry(event.target.value)} /></label>
            <label className={styles.field}>Ngôn ngữ<select value={language} onChange={(event) => setLanguage(event.target.value)}><option value="vi">Tiếng Việt (vi)</option><option value="en">English (en)</option></select></label>
            <label className={styles.field}>Thị trường<select value={market} onChange={(event) => setMarket(event.target.value)}><option value="VN">Việt Nam (VN)</option></select></label>
          </div>
          <div className={styles.pair}>
            <label className={styles.field}>base_url<input value={baseUrl} placeholder="https://pttstore.com" onChange={(event) => setBaseUrl(event.target.value)} /></label>
            <label className={styles.field}>URL pattern<input value={urlPattern} placeholder="Để trống nếu site chưa có mẫu URL" onChange={(event) => setUrlPattern(event.target.value)} /></label>
          </div>
        </section>

        <div className={styles.wiz2}>
          <section id="onboard-step-2" className={styles.card}>
            <div className={styles.cardHead}>
              <h2><span className={styles.num}>2</span> Dữ liệu đầu vào</h2>
              <div className={styles.actions}>
                {imported ? <span className={styles.fileBadge}>Đã nhập</span> : null}
                {token ? <button type="button" className="btn" onClick={() => void downloadSeoFile(token, '/api/v1/seo-agent/import/template.xlsx', 'mau-dau-vao-seo-geo.xlsx')}>⇩ Tải mẫu Excel đầu vào</button> : null}
                <button type="button" className="btn" onClick={() => fileRef.current?.click()}>⇧ Nhập từ Excel</button>
                <input ref={fileRef} type="file" accept=".xlsx" hidden onChange={(event) => { const file = event.target.files?.[0]; if (file) void onFile(file); }} />
              </div>
            </div>
            <div className={styles.g3}>
              <label className={styles.field}>GSC property<input value={gscProperty} placeholder="sc-domain:pttstore.com" onChange={(event) => setGscProperty(event.target.value)} /></label>
              <label className={styles.field}>Sitemap URL<input value={sitemapUrl} onChange={(event) => setSitemapUrl(event.target.value)} /></label>
              <label className={styles.field}>Đối thủ (mỗi dòng một domain)<textarea rows={3} value={competitors} onChange={(event) => setCompetitors(event.target.value)} /></label>
            </div>
            <div className={styles.data3}>
            <label className={styles.field}>Từ khoá gốc
              <textarea rows={4} value={keywords} onChange={(event) => setKeywords(event.target.value)} />
              <span className={styles.hint}>{keywordLines.length} từ khoá · {industry.trim() && keywordLines.length ? 1 : 0} ngành</span>
            </label>
            <div>
            <label className={styles.field}>Thương hiệu & sameAs<input value={brand} onChange={(event) => setBrand(event.target.value)} /></label>
            <div className={styles.chips}>
              {([
                ['Facebook', 'https://facebook.com/ten-trang'],
                ['Zalo OA', 'https://zalo.me/ten-oa'],
                ['Google Business', 'https://www.google.com/maps/place/ten-dia-diem'],
                ['YouTube', 'https://youtube.com/@kenh'],
              ] as const).map(([label, url]) => (
                <button type="button" key={label} className={styles.chip} onClick={() => setSameAsInput(url)}>{label}</button>
              ))}
            </div>
            <label className={styles.field}>URL hồ sơ
              <span className={styles.actions}>
                <input value={sameAsInput} placeholder="https://..." onChange={(event) => setSameAsInput(event.target.value)} />
                <button type="button" className="btn" onClick={() => {
                  const err = sameAsProfileError(sameAsInput);
                  if (err) { setFormError(err); return; }
                  setSameAs((current) => current.includes(sameAsInput.trim()) ? current : [...current, sameAsInput.trim()]);
                  setSameAsInput('');
                  setFormError('');
                }}>Thêm</button>
              </span>
              <span className={styles.hint}>Chỉ hồ sơ chính thức. Thiếu URL thì không lưu nhãn.</span>
              {sameAs.length === 0 ? <span className={styles.hint}>Chưa có hồ sơ sameAs.</span> : (
                <span className={styles.chips}>{sameAs.map((item) => <button type="button" key={item} className={styles.chip} onClick={() => setSameAs((current) => current.filter((url) => url !== item))}>{item} ×</button>)}</span>
              )}
            </label>
            </div>
            <label className={styles.field}>FAQ (mỗi dòng: câu hỏi | câu trả lời)
              <textarea rows={3} value={faq} onChange={(event) => setFaq(event.target.value)} />
              <span className={styles.hint}>{faqCount} câu hỏi</span>
            </label>
            </div>
            <div className={styles.cardHead}><h3>Từ khoá theo dõi thứ hạng</h3><button type="button" className="btn" onClick={() => setTracked((current) => [...current, { rowKey: newRowKey(), keyword: '', targetUrl: '', device: 'mobile', depth: 30, priority: 2 }])}>Thêm dòng</button></div>
            {tracked.length === 0 ? <p className={styles.hint}>Chưa có từ khoá theo dõi.</p> : (
              <div className={styles.tableWrap}>
                <table className={styles.miniTable}>
                  <thead><tr><th>Từ khoá</th><th>URL mục tiêu</th><th>Thiết bị</th><th>Độ sâu</th><th>Ưu tiên</th><th></th></tr></thead>
                  <tbody>
                    {trackedSlice.map((row, index) => {
                      const real = trackedPage * PAGE_SIZE + index;
                      return (
                        <tr key={row.rowKey}>
                          <td><input aria-label={`Từ khoá ${real + 1}`} value={row.keyword} onChange={(event) => setTracked((current) => current.map((item, itemIndex) => itemIndex === real ? { ...item, keyword: event.target.value } : item))} /></td>
                          <td><input aria-label={`URL ${real + 1}`} value={row.targetUrl} onChange={(event) => setTracked((current) => current.map((item, itemIndex) => itemIndex === real ? { ...item, targetUrl: event.target.value } : item))} /></td>
                          <td><select aria-label={`Thiết bị ${real + 1}`} value={row.device} onChange={(event) => setTracked((current) => current.map((item, itemIndex) => itemIndex === real ? { ...item, device: event.target.value === 'mobile' ? 'mobile' : 'desktop' } : item))}><option value="mobile">mobile</option><option value="desktop">desktop</option></select></td>
                          <td><input aria-label={`Độ sâu ${real + 1}`} value={row.depth} onChange={(event) => setTracked((current) => current.map((item, itemIndex) => itemIndex === real ? { ...item, depth: Number(event.target.value) || 0 } : item))} /></td>
                          <td><input aria-label={`Ưu tiên ${real + 1}`} value={row.priority} onChange={(event) => setTracked((current) => current.map((item, itemIndex) => itemIndex === real ? { ...item, priority: Number(event.target.value) || 0 } : item))} /></td>
                          <td><button type="button" className="btn" onClick={() => setTracked((current) => current.filter((_, itemIndex) => itemIndex !== real))}>Xóa</button></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                <div className={styles.pager}>
                  <span>Hiển thị {trackedSlice.length}/{tracked.length}</span>
                  <span className={styles.actions}>
                    <button type="button" className="btn" disabled={trackedPage === 0} onClick={() => setTrackedPage((page) => page - 1)}>Trước</button>
                    <button type="button" className="btn" disabled={(trackedPage + 1) * PAGE_SIZE >= tracked.length} onClick={() => setTrackedPage((page) => page + 1)}>Sau</button>
                  </span>
                </div>
              </div>
            )}
            <button type="button" className="btn" onClick={() => void loadPrompts()}>Nạp prompt GEO mẫu theo ngành</button>
            {promptError ? <p className={styles.errors}>{promptError}</p> : null}
            {prompts.length === 0 ? <p className={styles.hint}>Chưa có prompt GEO.</p> : (
              <ul className={styles.promptList}>
                {prompts.map((row, index) => (
                  <li key={row.rowKey} className={styles.promptRow}>
                    <input aria-label={`Prompt ${index + 1}`} value={row.promptText} onChange={(event) => setPrompts((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, promptText: event.target.value } : item))} />
                    <button type="button" className="btn" onClick={() => void persistPrompt(index)}>Lưu</button>
                    <button type="button" className="btn" onClick={() => void removePrompt(index)}>Xóa</button>
                  </li>
                ))}
              </ul>
            )}
            {previewErrors.length ? <ul className={styles.errors}>{previewErrors.map((item, index) => <li key={index}>{item.sheet} dòng {item.row}: {item.message}</li>)}</ul> : null}
            {importBundles.map((bundle, index) => (
              <div key={`${String(bundle.clientId)}-${String(bundle.projectName)}-${index}`} className="card2" style={{ marginTop: 8 }}>
                <div className="ch"><h3>{String(bundle.projectName || 'Dự án')}</h3><button type="button" className="btn sm" onClick={() => applyImportBundle(bundle)}>Đổ vào form</button></div>
                <div className="cb"><span className="hint">{String(bundle.domain || '')} · {Array.isArray(bundle.seeds) ? bundle.seeds.length : 0} từ khoá · {Array.isArray(bundle.workflows) ? bundle.workflows.length : 0} workflow</span></div>
              </div>
            ))}
          </section>

          <section id="onboard-step-3" className={styles.card}>
            <div className={styles.cardHead}><h2><span className={styles.num}>3</span> Workflow & ngân sách</h2><span className={styles.hint}>{selected.length}/{templates.length || 15} workflow · {dailyText}</span></div>
            {templatesLoading ? <p className={styles.hint}>Đang tải workflow…</p> : null}
            {templatesError ? <p className={styles.errors}>{templatesError}</p> : null}
            {!templatesLoading && !templatesError && templates.length === 0 ? <p className={styles.hint}>Chưa có workflow trong catalog.</p> : null}
            <div className={styles.wfgrid}>
              {GROUPS.map(([group, label]) => (
                <div key={group}>
                  <div className={styles.wfgTitle}>{label}</div>
                  {templates.filter((item) => item.group === group).map((item) => (
                    <label key={item.code} className={styles.wfOption}>
                      <input type="checkbox" checked={selected.includes(item.code)} onChange={(event) => setSelected((current) => event.target.checked ? [...current, item.code] : current.filter((code) => code !== item.code))} />
                      <span className={styles.codeBadge}>{item.code}</span>
                      <span>{seoTemplateDisplayName(item.code, item.name)}</span>
                    </label>
                  ))}
                </div>
              ))}
            </div>
            <div className={styles.pair}>
            <label className={styles.field}>Ngân sách AI / ngày (USD)
              <input value={aiCap} placeholder="Chưa cấu hình" disabled={!capEditor} onChange={(event) => setAiCap(event.target.value)} />
              <span className={styles.hint}>{capEditor ? 'USD, tính vào trần tổng. Để trống nếu chưa đổi.' : 'Chỉ CEO hoặc Marketing Leader được sửa.'}</span>
            </label>
            <label className={styles.field}>Trần DataForSEO / ngày
              <input value={dfsCap} placeholder="Chưa cấu hình" disabled={!capEditor} onChange={(event) => setDfsCap(event.target.value)} />
              <span className={styles.hint}>USD, tính vào trần tổng</span>
            </label>
            </div>
            <label className={styles.field}>Người duyệt
              <input readOnly value="CEO / Marketing Leader (MKL) / Account Manager" />
              <span className={styles.hint}>Chỉ CEO / MKL / Account Manager được duyệt.</span>
            </label>
            <div>
              <span className="fl">Kênh nhận</span>
              <div className="fi ro" data-sa="channel-field">
                <span>{channel === 'pdf' ? 'PDF' : 'CRM – mục SEO Agent'}</span>
                {channel === 'crm' ? <span className="st approved" data-sa="default-badge" style={{ marginLeft: 'auto' }}>Mặc định</span> : null}
              </div>
            </div>
            <h3>Kiểm tra điều kiện chạy</h3>
            <p className={styles.hint}>Kiểm tra trần và worker cho một workflow của site này. Không gọi API trả phí và không sửa website.</p>
            {!siteId ? <p className={styles.hint}>Lưu site trước khi kiểm tra.</p> : null}
            {!approver ? <p className={styles.hint}>Chỉ CEO, Marketing Leader hoặc Account Manager được kiểm tra.</p> : null}
            <label className={styles.field}>Workflow
              <select value={testCode} onChange={(event) => setTestCode(event.target.value)}>
                <option value="">Chọn workflow</option>
                {templates.map((item) => <option key={item.code} value={item.code}>{item.code} · {seoTemplateDisplayName(item.code, item.name)}</option>)}
              </select>
            </label>
            <button type="button" className="btn" disabled={!approver || !siteId || !testCode} onClick={() => void runCheck()}>Kiểm tra</button>
            {runs.length === 0 ? <p className={styles.hint}>Chưa có lần kiểm tra.</p> : (
              <ul className={styles.runList}>{runs.map((run) => (
                <li key={run.id} className={styles.runItem}><span className={styles.codeBadge}>{run.workflow_code}</span> <strong>{runLabel(run.status)}</strong><p className={styles.hint}>{run.message}</p></li>
              ))}</ul>
            )}
          </section>
        </div>

        <section id="onboard-step-4" className={`${styles.card} ${styles.confirm}`}>
          <div className={styles.cardHead}><h2><span className={styles.num}>4</span> Xác nhận</h2></div>
          <ul className={styles.checkList}>
            {checks.map((item) => <li key={item.text}><span className={item.ok ? styles.ok : styles.warn}>{item.ok ? '✓' : '!'}</span> {item.text}</li>)}
          </ul>
          <p className={styles.hint}>Gửi khởi tạo chỉ lưu cấu hình và tạo workflow ở trạng thái nháp. Workflow vẫn tắt cho tới khi được kích hoạt thủ công. Lưu nháp không tạo workflow.</p>
        </section>
      </div>
    </SeoPageShell>
  );
}

export default function SeoOnboardingRoute() {
  return <Suspense fallback={<p className="hint">Đang tải…</p>}><SeoOnboardingPage /></Suspense>;
}
