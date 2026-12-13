'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { SeoPageShell } from '@/components/seo';
import { useAdminCrmAuth } from '@/lib/admin/use-admin-crm-auth';
import { fetchCustomers } from '@/lib/api';
import { canViewSeoHub } from '@/lib/seo/caps';
import { seoTemplateDisplayName } from '@/lib/seo-template-label';
import { commitSeoImport, downloadSeoFile, fetchSeoAgentTemplates, fetchSeoPromptCatalog, previewSeoImport, saveSeoOnboarding, searchSeoClients } from '@/lib/seo-agent-api';
import styles from '../seo-agent.module.css';

export default function SeoOnboardingPage() {
  const { user, token, loading, error, logout } = useAdminCrmAuth((staff) => canViewSeoHub(staff));
  const [customers, setCustomers] = useState<Array<{ id: number; name: string }>>([]);
  const [templates, setTemplates] = useState<Array<{ code: string; name: string; group: string }>>([]);
  const [customerId, setCustomerId] = useState('');
  const [projectName, setProjectName] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientHits, setClientHits] = useState<Array<{ id: string; code: string; name: string }>>([]);
  const [domain, setDomain] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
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
  const [selected, setSelected] = useState<string[]>([]);
  const [message, setMessage] = useState('');
  const [previewErrors, setPreviewErrors] = useState<Array<{ sheet: string; row: number; message: string }>>([]);

  useEffect(() => {
    if (!token) return;
    void fetchCustomers(token, { limit: 50 }).then(setCustomers).catch(() => setCustomers([]));
    void fetchSeoAgentTemplates(token).then((out) => setTemplates(out.data)).catch(() => setTemplates([]));
  }, [token]);

  const loadPrompts = async () => {
    if (!token || !industry) return;
    const out = await fetchSeoPromptCatalog(token, industry);
    setMessage(`Đã nạp ${out.data.length} prompt mẫu ngành ${industry}. Chúng chỉ được lưu khi gửi khởi tạo.`);
  };

  const submit = async () => {
    if (!token) return;
    const body = {
      customerId,
      customerName: customers.find((row) => String(row.id) === customerId)?.name || '',
      clientId: clientId || null,
      projectId: null,
      projectName: projectName || domain,
      domain,
      baseUrl: baseUrl || (domain ? `https://${domain}` : ''),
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
      prompts: [],
      workflows: selected,
    };
    const out = await saveSeoOnboarding(token, body);
    setMessage(`Đã tạo bản nháp cho site ${out.data.siteId}. Trạng thái workflow: ${out.data.status}. Website không bị sửa.`);
  };

  const onFile = async (file: File) => {
    if (!token) return;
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
    const committed = await commitSeoImport(token, encoded);
    setMessage(`Đã nhập. Workflow ở trạng thái ${committed.data.status}.`);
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
        {loading ? <p>Đang tải…</p> : null}
        {error ? <p>{error}</p> : null}
        {message ? <p>{message}</p> : null}
        <div className={styles.grid}>
          <div className={styles.card}>
            <h2>Khách hàng & dự án</h2>
            <label className={styles.field}>Khách hàng *
              <select value={customerId} onChange={(event) => setCustomerId(event.target.value)}>
                <option value="">Chọn khách hàng CRM</option>
                {customers.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
              </select>
            </label>
            <label className={styles.field}>Dự án *
              <input value={projectName} onChange={(event) => setProjectName(event.target.value)} placeholder="Tên dự án (chưa có seo_projects)" />
            </label>
            <label className={styles.field}>Client *
              <input
                value={clientId}
                placeholder="Mã client, ví dụ ptt, hoặc chọn bên dưới"
                onChange={(event) => {
                  const value = event.target.value;
                  setClientId(value);
                  if (!token || value.trim().length < 1) {
                    setClientHits([]);
                    return;
                  }
                  void searchSeoClients(token, value.trim())
                    .then((out) => setClientHits(out.data))
                    .catch(() => setClientHits([]));
                }}
              />
            </label>
            {clientHits.length ? (
              <ul className={styles.clientHits}>
                {clientHits.map((hit) => (
                  <li key={hit.id}>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setClientId(hit.id);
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
            <label className={styles.field}>Ngành
              <input value={industry} onChange={(event) => setIndustry(event.target.value)} placeholder="spa" />
            </label>
            <button type="button" className="btn" onClick={() => void loadPrompts()}>Nạp prompt GEO mẫu theo ngành</button>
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
          <button type="button" className="btn btn-primary" onClick={() => void submit()}>Gửi khởi tạo →</button>
        </div>
      </div>
    </SeoPageShell>
  );
}
