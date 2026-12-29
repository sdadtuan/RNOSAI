export interface ParsedPage {
  url: string;
  status: number;
  location: string;
  noindex: boolean;
  canonical: string;
  title: string;
  metaDesc: string;
  h1: string;
  h1Count: number;
  wordCount: number;
  textExcerpt: string;
  schemaTypes: string[];
  internalLinks: string[];
  imgTotal: number;
  imgNoAlt: number;
  contentHash: string;
  shingleSrc: string;
  robotsBlocked: boolean;
  hreflang: Array<{ lang: string; href: string }>;
  fetchError: string;
}

export interface AuditIssue {
  url: string;
  category: string;
  code: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  message: string;
  suggestion: string;
  source: 'rule' | 'llm';
}

const WEIGHT = { critical: 25, high: 10, medium: 4, low: 1, info: 0 };

export function normUrl(url: string): string {
  return String(url || '').replace(/#.*$/, '').replace(/\/$/, '');
}

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of tag.matchAll(/([a-zA-Z:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
    out[match[1].toLowerCase()] = match[3] !== undefined ? match[3] : match[4];
  }
  return out;
}

function strip(value: string): string {
  return value.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}

export function contentHash(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  return String(hash >>> 0);
}

export function parsePage(url: string, status: number, headers: Record<string, string>, html: string, robotsBlocked = false): ParsedPage {
  const metas = [...html.matchAll(/<meta\s[^>]*>/gi)].map((match) => attrs(match[0]));
  const links = [...html.matchAll(/<link\s[^>]*>/gi)].map((match) => attrs(match[0]));
  const meta = (name: string) => {
    const found = metas.find((item) => (item.name || '').toLowerCase() === name);
    return found ? (found.content || '').trim() : '';
  };
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? strip(titleMatch[1]) : '';
  const h1s = [...html.matchAll(/<h1[\s>][\s\S]*?<\/h1>/gi)].map((match) => strip(match[0]));
  const canonicalTag = links.find((item) => (item.rel || '').toLowerCase().split(/\s+/).includes('canonical'));
  const hreflang = links.flatMap((item) => {
    const rel = (item.rel || '').toLowerCase().split(/\s+/);
    const lang = (item.hreflang || '').trim();
    const href = (item.href || '').trim();
    if (!rel.includes('alternate') || !lang || !href) return [];
    return [{ lang, href }];
  });
  const bodyHtml = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ');
  const text = strip(bodyHtml);
  const schemaTypes: string[] = [];
  for (const match of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(match[1]) as { '@graph'?: unknown[]; '@type'?: string | string[] } | unknown[];
      const arr = Array.isArray(parsed) ? parsed : (parsed['@graph'] || [parsed]);
      for (const node of arr) {
        const typed = node as { '@type'?: string | string[] };
        if (typed?.['@type']) schemaTypes.push(...(Array.isArray(typed['@type']) ? typed['@type'] : [typed['@type']]));
      }
    } catch {
      schemaTypes.push('JSON_LD_LOI');
    }
  }
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { host = ''; }
  const internal = new Set<string>();
  for (const match of html.matchAll(/<a\s[^>]*href\s*=\s*["']([^"'#]+)["']/gi)) {
    try {
      const target = new URL(match[1], url);
      if (target.hostname.replace(/^www\./, '') === host) {
        target.hash = '';
        internal.add(target.href.replace(/\/$/, ''));
      }
    } catch { /* skip bad href */ }
  }
  const imgs = [...html.matchAll(/<img\s[^>]*>/gi)].map((match) => attrs(match[0]));
  const metaRobots = `${meta('robots')} ${meta('googlebot')}`.toLowerCase().trim();
  const xRobots = String(headers['x-robots-tag'] || '').toLowerCase();
  return {
    url,
    status,
    location: headers.location || '',
    noindex: /noindex/.test(`${metaRobots} ${xRobots}`),
    canonical: canonicalTag ? (canonicalTag.href || '') : '',
    title,
    metaDesc: meta('description'),
    h1: h1s[0] || '',
    h1Count: h1s.length,
    wordCount: text ? text.split(' ').length : 0,
    textExcerpt: text.slice(0, 3000),
    schemaTypes: [...new Set(schemaTypes)],
    internalLinks: [...internal].slice(0, 500),
    imgTotal: imgs.length,
    imgNoAlt: imgs.filter((item) => !('alt' in item)).length,
    contentHash: contentHash(text),
    shingleSrc: text.split(' ').slice(0, 600).join(' ').toLowerCase(),
    robotsBlocked,
    hreflang,
    fetchError: '',
  };
}

export function sitemapLocs(xml: string): string[] {
  return [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((match) => match[1].replace(/&amp;/g, '&'));
}

export function isSitemapIndex(xml: string): boolean {
  return /<sitemapindex[\s>]/i.test(xml);
}

export function robotsDisallowAll(txt: string): boolean {
  const lines = String(txt || '').split(/\r?\n/).map((line) => line.replace(/#.*/, '').trim()).filter(Boolean);
  let agents: string[] = [];
  let lastUA = false;
  let blocked = false;
  for (const line of lines) {
    const index = line.indexOf(':');
    if (index < 0) continue;
    const key = line.slice(0, index).trim().toLowerCase();
    const val = line.slice(index + 1).trim();
    if (key === 'user-agent') {
      if (!lastUA) agents = [];
      agents.push(val.toLowerCase());
      lastUA = true;
      continue;
    }
    lastUA = false;
    if ((agents.includes('*') || agents.includes('ptt-seo-agent')) && key === 'disallow' && val === '/') blocked = true;
  }
  return blocked;
}

export function scoreTechnical(pages: ParsedPage[], baseUrl: string, robotsTxt: string): { score: number; issues: AuditIssue[]; capped: boolean } {
  const issues: AuditIssue[] = [];
  const add = (url: string, category: string, code: string, severity: AuditIssue['severity'], message: string, suggestion: string) => {
    issues.push({ url, category, code, severity, message, suggestion, source: 'rule' });
  };
  if (pages.some((page) => page.robotsBlocked) || robotsDisallowAll(robotsTxt)) {
    add(`${baseUrl.replace(/\/$/, '')}/robots.txt`, 'technical', 'ROBOTS_DISALLOW_ALL', 'critical',
      'robots.txt chặn toàn site (Disallow: /) cho User-agent *',
      'Chỉ gỡ khi sẵn sàng cho index; quyết định chính sách cho Googlebot, Bingbot, OAI-SearchBot, PerplexityBot (cần người duyệt).');
  }
  if (robotsTxt && !/sitemap\s*:/i.test(robotsTxt)) {
    add(`${baseUrl.replace(/\/$/, '')}/robots.txt`, 'technical', 'ROBOTS_NO_SITEMAP', 'low',
      'robots.txt không khai báo Sitemap:', 'Thêm dòng Sitemap: <URL sitemap>.');
  }
  const inl: Record<string, number> = {};
  pages.forEach((page) => page.internalLinks.forEach((link) => {
    if (normUrl(link) !== normUrl(page.url)) inl[normUrl(link)] = (inl[normUrl(link)] || 0) + 1;
  }));
  const titles: Record<string, string[]> = {};
  const descs: Record<string, string[]> = {};
  const hashes: Record<string, string[]> = {};
  pages.forEach((page) => {
    if (page.status !== 200) return;
    if (page.title) (titles[page.title] = titles[page.title] || []).push(page.url);
    if (page.metaDesc) (descs[page.metaDesc] = descs[page.metaDesc] || []).push(page.url);
    if (page.wordCount > 50) (hashes[page.contentHash] = hashes[page.contentHash] || []).push(page.url);
  });
  for (const page of pages) {
    const url = page.url;
    if (page.status === 0) add(url, 'technical', 'HTTP_NO_RESPONSE', 'critical', 'URL không phản hồi (timeout, DNS hoặc lỗi kết nối). HTTP status = 0.', 'Kiểm tra DNS, TLS, timeout và firewall. Đo lại sau khi origin phản hồi.');
    else if (page.status >= 500) add(url, 'technical', 'HTTP_5XX', 'critical', `Lỗi máy chủ HTTP ${page.status}`, 'Kiểm tra log server và khôi phục origin. Crawl lại sau khi URL trả 200.');
    else if (page.status >= 400) add(url, 'technical', 'HTTP_4XX', 'high', `URL trong sitemap trả mã ${page.status}`, 'Gỡ khỏi sitemap hoặc khôi phục trang.');
    else if (page.status >= 300) add(url, 'technical', 'REDIRECT_IN_SITEMAP', 'medium', `URL trong sitemap chuyển hướng tới ${page.location}`, 'Đưa URL đích vào sitemap.');
    if (page.status !== 200) continue;
    if (page.noindex) add(url, 'technical', 'NOINDEX_IN_SITEMAP', 'critical', 'Trang có noindex (meta/X-Robots-Tag) nhưng nằm trong sitemap', 'Bỏ noindex khi trang đủ chất lượng, hoặc bỏ khỏi sitemap.');
    if (!page.canonical) add(url, 'technical', 'CANONICAL_MISSING', 'medium', 'Thiếu thẻ canonical', 'Thêm canonical tự trỏ.');
    else if (normUrl(page.canonical) !== normUrl(url)) add(url, 'technical', 'CANONICAL_OTHER', 'medium', `Canonical trỏ sang URL khác: ${page.canonical}`, 'Xác nhận có chủ ý (gộp trang) hay lỗi template.');
    if (!page.title) add(url, 'onpage', 'TITLE_MISSING', 'high', 'Thiếu thẻ title', 'Viết title 30-60 ký tự chứa từ khoá chính.');
    else if (page.title.length < 30 || page.title.length > 65) add(url, 'onpage', 'TITLE_LENGTH', 'low', `Title dài ${page.title.length} ký tự`, 'Giữ khoảng 30-60 ký tự.');
    if (!page.metaDesc) add(url, 'onpage', 'META_DESC_MISSING', 'medium', 'Thiếu meta description', 'Viết 70-160 ký tự, nêu lợi ích + lời kêu gọi.');
    if (page.h1Count !== 1) add(url, 'onpage', 'H1_COUNT', 'medium', `Số thẻ H1 = ${page.h1Count}`, 'Mỗi trang đúng 1 H1.');
    if (page.wordCount < 300) add(url, 'pseo', 'THIN_CONTENT', 'medium', `Nội dung mỏng: ${page.wordCount} từ`, 'Bổ sung nội dung riêng theo ngành.');
    if (!page.schemaTypes.length) add(url, 'technical', 'NO_STRUCTURED_DATA', 'low', 'Không có JSON-LD', 'Thêm schema đúng với nội dung thật.');
    if (page.schemaTypes.includes('JSON_LD_LOI')) add(url, 'technical', 'JSON_LD_INVALID', 'medium', 'JSON-LD không parse được', 'Sửa cú pháp JSON-LD.');
    if (page.imgNoAlt > 0) add(url, 'onpage', 'IMG_NO_ALT', 'low', `${page.imgNoAlt}/${page.imgTotal} ảnh thiếu thuộc tính alt`, 'Thêm alt mô tả.');
    if (!inl[normUrl(url)] && normUrl(url) !== normUrl(baseUrl)) {
      add(url, 'technical', 'ORPHAN_PAGE', 'medium', 'Không có liên kết nội bộ trỏ tới (trong các trang đã crawl)', 'Liên kết từ trang hub ngành / breadcrumb / trang liên quan.');
    }
  }
  Object.values(titles).forEach((urls) => {
    if (urls.length > 1) urls.forEach((url) => add(url, 'onpage', 'TITLE_DUPLICATE', 'medium', `Title trùng với ${urls.length - 1} trang khác`, 'Đưa biến riêng vào title.'));
  });
  Object.values(descs).forEach((urls) => {
    if (urls.length > 1) urls.forEach((url) => add(url, 'onpage', 'META_DESC_DUPLICATE', 'low', `Meta description trùng ${urls.length} trang`, 'Viết riêng theo trang.'));
  });
  Object.values(hashes).forEach((urls) => {
    if (urls.length > 1) urls.forEach((url) => add(url, 'pseo', 'DUPLICATE_CONTENT', 'high', `Nội dung trùng y hệt ${urls.length - 1} trang khác`, 'Gộp/canonical hoặc viết khác biệt.'));
  });
  const shingles = pages.filter((page) => page.status === 200 && page.wordCount > 100).slice(0, 300).map((page) => {
    const words = page.shingleSrc.split(' ');
    const set = new Set<string>();
    for (let i = 0; i + 5 <= words.length; i += 2) set.add(words.slice(i, i + 5).join(' '));
    return { url: page.url, set, hash: page.contentHash };
  });
  const near = new Set<string>();
  for (let a = 0; a < shingles.length; a += 1) {
    for (let b = a + 1; b < shingles.length; b += 1) {
      if (shingles[a].hash === shingles[b].hash) continue;
      const left = shingles[a].set;
      const right = shingles[b].set;
      if (!left.size || !right.size) continue;
      let inter = 0;
      for (const token of left) if (right.has(token)) inter += 1;
      if (inter / (left.size + right.size - inter) >= 0.85) {
        near.add(shingles[a].url);
        near.add(shingles[b].url);
      }
    }
  }
  near.forEach((url) => add(url, 'pseo', 'NEAR_DUPLICATE', 'high', 'Gần trùng lặp (Jaccard >= 0,85) với trang khác cùng template', 'Tăng phần nội dung riêng.'));
  const total = Math.max(1, pages.length);
  const byCode: Record<string, { sev: AuditIssue['severity']; urls: Set<string> }> = {};
  issues.forEach((issue) => {
    const bucket = byCode[issue.code] || { sev: issue.severity, urls: new Set<string>() };
    bucket.urls.add(issue.url);
    byCode[issue.code] = bucket;
  });
  let penalty = 0;
  const sitewide = ['ROBOTS_DISALLOW_ALL', 'ROBOTS_NO_SITEMAP'];
  Object.entries(byCode).forEach(([code, bucket]) => {
    penalty += WEIGHT[bucket.sev] * (sitewide.includes(code) ? 1 : Math.min(1, bucket.urls.size / total));
  });
  const noindexRatio = (byCode.NOINDEX_IN_SITEMAP ? byCode.NOINDEX_IN_SITEMAP.urls.size : 0) / total;
  const capped = Boolean(byCode.ROBOTS_DISALLOW_ALL) || noindexRatio > 0.5;
  let score = Math.max(0, Math.round((100 - penalty) * 10) / 10);
  if (capped) score = Math.min(score, 20);
  return { score, issues, capped };
}

const BOTS = [
  { ua: 'Googlebot', role: 'Google Search + AI Overviews/AI Mode', want: 'allow', sev: 'critical' as const },
  { ua: 'Bingbot', role: 'Bing (nguồn của Copilot)', want: 'allow', sev: 'high' as const },
  { ua: 'OAI-SearchBot', role: 'hiển thị/trích dẫn trong ChatGPT search', want: 'allow', sev: 'high' as const },
  { ua: 'ChatGPT-User', role: 'ChatGPT mở trang theo yêu cầu người dùng', want: 'allow', sev: 'medium' as const },
  { ua: 'PerplexityBot', role: 'hiển thị/trích dẫn trong Perplexity', want: 'allow', sev: 'high' as const },
  { ua: 'Perplexity-User', role: 'Perplexity mở trang theo yêu cầu người dùng', want: 'allow', sev: 'medium' as const },
  { ua: 'GPTBot', role: 'dữ liệu huấn luyện mô hình OpenAI', want: 'policy', sev: 'info' as const },
  { ua: 'Google-Extended', role: 'token cho phép dùng nội dung cho Gemini', want: 'policy', sev: 'info' as const },
];

function robotGroups(txt: string): Array<{ agents: string[]; rules: Array<{ k: string; v: string }> }> {
  const groups: Array<{ agents: string[]; rules: Array<{ k: string; v: string }> }> = [];
  let cur: { agents: string[]; rules: Array<{ k: string; v: string }> } | null = null;
  let lastUA = false;
  String(txt || '').split(/\r?\n/).forEach((line) => {
    const cleaned = line.replace(/#.*/, '').trim();
    if (!cleaned) return;
    const index = cleaned.indexOf(':');
    if (index < 0) return;
    const key = cleaned.slice(0, index).trim().toLowerCase();
    const value = cleaned.slice(index + 1).trim();
    if (key === 'user-agent') {
      if (!lastUA || !cur) {
        cur = { agents: [], rules: [] };
        groups.push(cur);
      }
      cur.agents.push(value.toLowerCase());
      lastUA = true;
    } else {
      lastUA = false;
      if (cur && (key === 'allow' || key === 'disallow')) cur.rules.push({ k: key, v: value });
    }
  });
  return groups;
}

function rootBlocked(groups: ReturnType<typeof robotGroups>, ua: string): boolean {
  const own = groups.filter((group) => group.agents.includes(ua.toLowerCase()));
  const use = own.length ? own : groups.filter((group) => group.agents.includes('*'));
  const rules = use.flatMap((group) => group.rules);
  return rules.some((rule) => rule.k === 'disallow' && rule.v === '/')
    && !rules.some((rule) => rule.k === 'allow' && (rule.v === '/' || rule.v === '/$'));
}

export function scoreGeoOnsite(baseUrl: string, homeHtml: string, robotsTxt: string, robotsStatus: number, llmsBody: string, llmsStatus: number, xRobots = ''): { score: number; issues: AuditIssue[]; checks: Record<string, string> } {
  const issues: AuditIssue[] = [];
  const checks: Record<string, string> = {};
  const add = (code: string, severity: AuditIssue['severity'], message: string, suggestion: string, url?: string) => {
    issues.push({ url: url || baseUrl, category: 'geo', code, severity, message, suggestion, source: 'rule' });
  };
  const groups = robotGroups(robotsStatus === 200 ? robotsTxt : '');
  BOTS.forEach((bot) => {
    const blocked = rootBlocked(groups, bot.ua);
    checks[bot.ua] = blocked ? 'chặn' : 'cho phép';
    const codeUa = bot.ua.toUpperCase().replace(/[^A-Z]/g, '_');
    if (blocked && bot.want === 'allow') {
      add(`AI_BOT_BLOCKED_${codeUa}`, bot.sev, `${bot.ua} bị chặn (${bot.role})`, 'Cân nhắc cho phép trong robots.txt nếu muốn xuất hiện ở kênh này (cần duyệt).', `${baseUrl}/robots.txt`);
    }
    if (bot.want === 'policy') {
      add(`AI_POLICY_${codeUa}`, 'info', `${bot.ua}: ${checks[bot.ua]} (${bot.role})`, 'Quyết định chính sách dữ liệu huấn luyện.', `${baseUrl}/robots.txt`);
    }
  });
  const metas = [...homeHtml.matchAll(/<meta\s[^>]*>/gi)].map((match) => attrs(match[0]));
  const robotsMeta = metas
    .filter((item) => ['robots', 'googlebot'].includes((item.name || '').toLowerCase()))
    .map((item) => (item.content || '').toLowerCase())
    .join(' ') + ` ${xRobots.toLowerCase()}`;
  if (/noindex/.test(robotsMeta)) add('HOME_NOINDEX', 'critical', 'Trang chủ có meta noindex', 'Gỡ noindex khi sẵn sàng (cần duyệt).');
  if (/nosnippet|max-snippet:\s*0/.test(robotsMeta)) add('HOME_NOSNIPPET', 'high', 'Trang chủ chặn snippet', 'Bỏ nếu muốn được trích trong AI Overviews.');
  const types: string[] = [];
  let sameAs = 0;
  let hasFaq = false;
  for (const match of homeHtml.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(match[1]) as Record<string, unknown> | unknown[];
      const arr = Array.isArray(parsed) ? parsed : ((parsed['@graph'] as unknown[]) || [parsed]);
      arr.forEach((node) => {
        if (!node || typeof node !== 'object') return;
        const record = node as Record<string, unknown>;
        const rawType = record['@type'];
        const typeList = Array.isArray(rawType) ? rawType.map(String) : rawType ? [String(rawType)] : [];
        typeList.forEach((type) => types.push(String(type)));
        if (record.sameAs) sameAs += [].concat(record.sameAs as never).length;
        if (typeList.includes('FAQPage')) hasFaq = true;
      });
    } catch {
      add('JSON_LD_INVALID', 'medium', 'JSON-LD trang chủ lỗi cú pháp', 'Sửa JSON-LD.');
    }
  }
  checks.schema = [...new Set(types)].join(',');
  if (!types.some((type) => ['Organization', 'LocalBusiness', 'Corporation', 'ProfessionalService', 'OnlineStore'].includes(type))) {
    add('NO_ORG_SCHEMA', 'high', 'Thiếu schema Organization/LocalBusiness', 'Thêm Organization từ hồ sơ thật.');
  }
  if (!types.includes('WebSite')) add('NO_WEBSITE_SCHEMA', 'low', 'Thiếu schema WebSite', 'Thêm WebSite + name.');
  if (sameAs === 0) add('NO_SAMEAS', 'medium', 'Không có sameAs liên kết hồ sơ thương hiệu', 'Thêm sameAs tới các hồ sơ chính thức.');
  if (!hasFaq) add('NO_FAQ', 'low', 'Trang chủ không có FAQ có cấu trúc', 'Thêm FAQ trả lời ngắn, đúng sự thật.');
  const hrefs = [...homeHtml.matchAll(/<a\s[^>]*href\s*=\s*["']([^"']+)["']/gi)].map((match) => match[1].toLowerCase());
  if (!hrefs.some((href) => /gioi-thieu|ve-chung-toi|about/.test(href))) add('NO_ABOUT_LINK', 'medium', 'Không thấy liên kết trang Giới thiệu', 'Có trang Giới thiệu nêu pháp nhân, MST, địa chỉ.');
  if (!hrefs.some((href) => href.startsWith('tel:') || href.startsWith('mailto:') || /lien-he|contact/.test(href))) {
    add('NO_CONTACT', 'medium', 'Không thấy thông tin liên hệ rõ ràng', 'Thêm số điện thoại/email/trang liên hệ.');
  }
  const hasLlms = llmsStatus === 200 && /^\s*#\s+\S/.test(String(llmsBody || ''));
  checks.llms_txt = hasLlms ? 'có' : 'không';
  if (!hasLlms) add('NO_LLMS_TXT', 'info', 'Chưa có /llms.txt', 'Tuỳ chọn. Không phải tín hiệu xếp hạng.', `${baseUrl}/llms.txt`);
  const weights = { critical: 30, high: 12, medium: 5, low: 2, info: 0 };
  let penalty = 0;
  const seen = new Set<string>();
  issues.forEach((issue) => {
    if (!seen.has(issue.code)) {
      seen.add(issue.code);
      penalty += weights[issue.severity];
    }
  });
  return { score: Math.max(0, 100 - penalty), issues, checks };
}
