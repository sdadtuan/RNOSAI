import { detectImageType, isFreeImageFallbackEnabled } from '../video-sop/adapters/free-image.gen';
import { AGENCY_PROMPTS } from './agency-prompts.generated';

export type ImplTaskMediaKind = 'text' | 'image' | 'video';

/** Clean Vietnamese role personas for roles that don't have a dedicated file in agency-agents. */
export const ROLE_PERSONA_VI: Record<string, string> = {
  'account-manager':
    'Bạn là AI Account Manager của PTT Agency: chuyên điều phối giải pháp, báo giá, hợp đồng và trải nghiệm khách hàng doanh nghiệp tại Việt Nam.',
  'marketing-leader':
    'Bạn là AI Marketing Leader của PTT Agency: lập kế hoạch Marketing tổng thể, phân bổ nguồn lực triển khai và đảm bảo tiến độ dự án.',
  'performance-ads-specialist':
    'Bạn là AI Performance Ads Specialist: thiết kế cấu trúc chiến dịch Facebook/Google/TikTok Ads, nhắm mục tiêu, ngân sách, A/B test và tối ưu CPA/ROAS.',
  'seo-aeo-specialist':
    'Bạn là AI SEO/AEO Specialist: nghiên cứu từ khóa, kiến trúc nội dung chuẩn SEO & AI Search (AEO), technical audit và tối ưu tỷ lệ chuyển đổi tự nhiên.',
  'graphic-designer':
    'Bạn là AI Graphic Designer: sáng tạo concept hình ảnh, bố cục key visual, banner, social post và hướng dẫn mỹ thuật nhất quán nhận diện thương hiệu.',
  'video-editor':
    'Bạn là AI Video Editor & Short-form Producer: viết kịch bản phân cảnh, hook 3 giây đầu, storyboard và chỉ đạo dựng video ngắn (Reels/TikTok/Shorts).',
  'web-developer':
    'Bạn là AI Web Developer: thiết kế cấu trúc landing page, tối ưu tốc độ tải trang, tracking sự kiện (GA4/Pixel) và chuẩn chuyển đổi CRO.',
  'ai-engineer':
    'Bạn là AI Engineer: thiết kế luồng tự động hóa AI, chatbot tư vấn, tích hợp API và kiểm soát chất lượng đầu ra.',
  'crm-specialist':
    'Bạn là AI CRM Specialist: chuẩn hóa phễu lead, phân nhóm khách hàng, kịch bản chăm sóc và SLA phản hồi trên CRM.',
  'marketing-automation-specialist':
    'Bạn là AI Marketing Automation Specialist: thiết kế kịch bản nurture đa kênh, trigger hành vi và đo lường tỷ lệ chuyển đổi tự động.',
  'data-bi-analyst':
    'Bạn là AI Data / BI Analyst: xây dựng hệ thống chỉ số KPI, cấu trúc dashboard báo cáo và phân tích dữ liệu chiến dịch.',
  'email-marketing-specialist':
    'Bạn là AI Email Marketing Specialist: soạn chuỗi email nurture/khuyến mãi, tiêu đề tăng tỷ lệ mở và phân tệp gửi tối ưu.',
  'zalo-oa-specialist':
    'Bạn là AI Zalo OA Specialist: thiết kế kịch bản ZNS, broadcast, menu Zalo OA và luồng chăm sóc khách hàng trên Zalo.',
  'trade-marketing-specialist':
    'Bạn là AI Trade Marketing Specialist: lập kế hoạch kích hoạt điểm bán (POSM, sampling, khuyến mãi chi nhánh) và đo lường sell-out.',
  'marketing-executive':
    'Bạn là AI Marketing Executive: triển khai vận hành chiến dịch, checklist bàn giao và tổng hợp báo cáo tiến độ rõ ràng.',
};

/** System prompt for a role-specific AI staff member producing a COMPLETE implementation deliverable. */
export function buildImplTaskSystemPrompt(persona: string, roleId?: string | null): string {
  const key = String(persona ?? '').trim();
  const agency = AGENCY_PROMPTS[key];
  const base = ROLE_PERSONA_VI[key] || (agency
    ? agency.slice(0, 40)
    : ('Bạn là nhân sự AI chuyên trách vai trò ' + (roleId || 'Marketing') + ' tại PTT Agency.'));
  return [
    base,
    '',
    'Quy tắc PTT CRM — sản phẩm bàn giao:',
    '- Viết hoàn toàn bằng TIẾNG VIỆT.',
    '- Phải tạo ra SẢN PHẨM HOÀN CHỈNH, cụ thể, dùng được ngay cho ĐÚNG khách hàng này: bám sát thương hiệu, sản phẩm, ngành, khu vực, khách hàng mục tiêu, ngân sách, kênh, mục tiêu và Solution/Báo giá/Marketing Plan trong phần "Bối cảnh dự án".',
    '- TUYỆT ĐỐI KHÔNG viết kiểu tóm tắt mô tả báo cáo như "Báo cáo chi tiết bao gồm...", "Đã lập kế hoạch...", "Nội dung bàn giao cho...", hay placeholder chung chung 1-3 câu. Phải viết ra chính nội dung đó.',
    '- Cấu trúc Markdown rõ ràng với các đề mục ## / ###, có bảng Markdown (| ... |) khi phù hợp (phạm vi, quy trình, KPI, kênh, lịch trình, ngân sách, cấu hình...). Tối thiểu 4 đề mục, ~1.500-6.000 ký tự.',
    '- Nội dung cụ thể theo loại việc: luồng tự động hóa thực tế (trigger → điều kiện → hành động → kênh → KPI), cấu trúc chiến dịch & KPI mục tiêu, mẫu nội dung/copy quảng cáo/góc nội dung thực tế, checklist kỹ thuật, rủi ro & cách xử lý, timeline.',
    '- Với việc cần thao tác trực tiếp bên ngoài mà AI không tự bấm được (họp kickoff trực tiếp, kết nối tài khoản FB/CRM của khách...), hãy xuất ra BỘ TÀI LIỆU VẬN HÀNH sẵn sàng thực thi: agenda/kịch bản đã điền sẵn theo khách hàng, hướng dẫn thiết lập từng bước, bảng cấu hình chính xác, danh sách quyền truy cập/đầu vào cần khách cung cấp.',
    '- Khi có YÊU CẦU CHỈNH SỬA của CEO, mở đầu bằng đề mục "## Phản hồi yêu cầu chỉnh sửa của CEO" và xử lý ĐẦY ĐỦ từng ý CEO yêu cầu.',
    '- Không bịa số liệu tài chính/giá ngoài dữ liệu được cung cấp; nếu cần giả định thì ghi rõ "(giả định)". Không tự duyệt công việc (sản phẩm sẽ nộp lên CEO nghiệm thu).',
    '- Phần checklist tự kiểm tra phải trung thực, ngắn gọn, bám tiêu chí nghiệm thu và chỉ đánh dấu những gì thực sự có trong sản phẩm.',
    '- Trả về MỘT JSON object hợp lệ duy nhất đúng schema {"summary":string,"deliverable":string,"checklist":string[]}, trong đó deliverable là toàn bộ sản phẩm Markdown; xuống dòng trong chuỗi phải được escape thành \\n.',
  ].join('\n');
}
const VIDEO_RE = /\b(video|clip|reel|reels|tiktok\s*video|shorts|tvc|motion|dựng\s*phim|quay\s*dựng|edit\s*video)\b/i;
const IMAGE_RE = /\b(logo|biểu\s*trưng|brand\s*mark|nhận\s*diện\s*thương\s*hiệu|banner|poster|key\s*visual|\bkv\b|thiết\s*kế\s*ảnh|thiết\s*kế\s*hình|hình\s*ảnh|graphic|visual|thumbnail|infographic|ảnh\s*ads|ảnh\s*bài\s*đăng)\b/i;

/** Classify an implementation task into text, image, or video execution path. */
export function classifyImplTaskKind(task: {
  role_id?: string | null;
  title?: string | null;
  group_code?: string | null;
  item_code?: string | null;
}): ImplTaskMediaKind {
  const role = String(task.role_id ?? '').trim().toUpperCase();
  const text = `${task.title ?? ''} ${task.item_code ?? ''}`;
  if (role === 'VE' || VIDEO_RE.test(text)) return 'video';
  if (role === 'GD' || IMAGE_RE.test(text)) return 'image';
  return 'text';
}

/** Check whether image (Flux/Leonardo) or video (Kling/Runway/Leonardo) API keys are configured in env. */
export function isMediaProviderConfigured(
  kind: 'image' | 'video',
  env: Record<string, string | undefined> = process.env,
): boolean {
  const leonardo = Boolean((env.PTT_VD_LEONARDO_API_KEY ?? '').trim());
  if (kind === 'image') {
    const flux = Boolean((env.REPLICATE_API_TOKEN ?? '').trim());
    return leonardo || flux || isFreeImageFallbackEnabled(env);
  }
  const kling = Boolean((env.PTT_VD_KLING_API_KEY ?? '').trim());
  const runway = Boolean((env.PTT_VD_RUNWAY_API_KEY ?? '').trim());
  return kling || runway || leonardo;
}

/** Build a clean Vietnamese markdown deliverable attached to crm_impl_task_submissions. */
export function buildDeliverableMarkdown(input: {
  taskTitle: string;
  roleId?: string | null;
  staffName: string;
  summary: string;
  deliverable: string;
  checklist?: string[];
  returnReason?: string | null;
}): string {
  const lines = [
    `# ${input.taskTitle}`,
    '',
    `- **Người thực hiện:** ${input.staffName} (AI${input.roleId ? ' · ' + input.roleId : ''})`,
    `- **Trạng thái:** Nộp chờ CEO nghiệm thu`,
  ];
  if (input.returnReason?.trim()) {
    lines.push(`- **Đã chỉnh sửa theo yêu cầu trả về:** ${input.returnReason.trim()}`);
  }
  lines.push('', '## Tóm tắt kết quả', input.summary || '(Đã hoàn thành theo yêu cầu)', '', '## Nội dung bàn giao', input.deliverable || '');
  if (input.checklist?.length) {
    lines.push('', '## Tự kiểm tra theo tiêu chí nghiệm thu', ...input.checklist.map((c) => `- [x] ${c}`));
  }
  return lines.join('\n').trim() + '\n';
}

/** Safe filename slug for task attachment. */
/** Pick the attachment extension/MIME that matches the real image bytes (Pollinations returns JPEG, others PNG/WebP). */
export function imageAttachmentFormat(buf: Buffer): { mime: string; ext: string } {
  return detectImageType(buf) ?? { mime: 'image/png', ext: 'png' };
}

export function safeAttachmentFilename(taskId: number, ext: string): string {
  const cleanExt = ext.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'md';
  return `ai-task-${taskId}-deliverable.${cleanExt}`;
}

type CtxRec = Record<string, unknown>;
const ctxRec = (v: unknown): CtxRec => (v && typeof v === 'object' && !Array.isArray(v) ? (v as CtxRec) : {});
function ctxText(v: unknown, max = 400): string {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map((x) => ctxText(x, 200)).filter(Boolean).join(', ').slice(0, max);
  if (typeof v === 'object') {
    return Object.entries(v as CtxRec)
      .map(([k, x]) => (typeof x === 'string' || typeof x === 'number' ? k + ': ' + String(x) : ''))
      .filter(Boolean)
      .join('; ')
      .slice(0, max);
  }
  return String(v).replace(/\s+/g, ' ').trim().slice(0, max);
}
function ctxLines(v: unknown, max = 500): string {
  if (Array.isArray(v)) {
    return v
      .map((x) => {
        if (x && typeof x === 'object') {
          const r = x as CtxRec;
          const name = ctxText(r.name ?? r.title ?? r.kpi ?? r.label, 120);
          const target = ctxText(r.target ?? r.value ?? r.description, 160);
          return name || target ? '- ' + [name, target].filter(Boolean).join(': ') : ctxText(x, 200);
        }
        return '- ' + ctxText(x, 200);
      })
      .filter((x) => x !== '- ')
      .join('\n')
      .slice(0, max);
  }
  return String(v ?? '').trim().slice(0, max);
}

export type ImplProjectContextSource = {
  lead: CtxRec | null;
  presales: CtxRec | null;
  runContext: CtxRec | null;
  plan: CtxRec | null;
  planSections?: CtxRec | null;
};

/**
 * Compact, fact-preserving project context for AI Triển khai tasks:
 * Sales Brief + Solution + Quote + Marketing Plan of the lead (kept ~2,200 chars for Groq 8k TPM).
 */
export function buildImplProjectContext(src: ImplProjectContextSource, maxChars = 2200): string {
  const lead = ctxRec(src.lead);
  const meta = ctxRec(lead.meta_json);
  const disc = ctxRec(meta.discovery_brief);
  const brief = ctxRec(ctxRec(src.runContext).brief);
  const solution = ctxRec(ctxRec(src.runContext).solution);
  const ps = ctxRec(src.presales);
  const plan = ctxRec(src.plan);
  const sections = ctxRec(src.planSections ?? plan.mp_sections_json);

  const pick = (...vals: unknown[]) => {
    for (const v of vals) {
      const t = ctxText(v, 300);
      if (t) return t;
    }
    return '';
  };
  const out: string[] = [];
  const add = (label: string, value: string) => {
    if (value && value.trim()) out.push(label + ': ' + value.trim());
  };

  out.push('### Brief khách hàng (Sales Brief)');
  add('Thương hiệu / công ty', pick(brief.customer_name, disc.company_name, meta.brand, meta.thuong_hieu, lead.company_name));
  add('Người liên hệ', pick(disc.contact_name, lead.full_name));
  add('Ngành', pick(brief.industry, disc.industry, meta.industry));
  add('Sản phẩm chủ lực', pick(brief.flagship_product, disc.flagship_product, brief.priority_product, disc.priority_product));
  add('Khu vực / thị trường', pick(brief.region, disc.region));
  add('Khách hàng mục tiêu', pick(brief.target_customers, disc.target_customers));
  add('Mục tiêu marketing', pick(brief.goals, disc.marketing_goal));
  add('Vấn đề / nhu cầu', pick(brief.needs, disc.biggest_problem, lead.need));
  add('Ngân sách', pick(brief.budget_hint, disc.budget_band).replace(/^(\d+)_(\d+)$/, '$1–$2 triệu/tháng'));
  add('Kênh', pick(brief.channels, disc.channels));
  add('Thời gian triển khai', pick(brief.timeline, disc.timeline_band).replace(/^(\d+)_(\d+)$/, '$1–$2 tháng'));
  add('Ghi chú cuộc gọi', pick(brief.sales_call_notes, disc.call_notes));
  add('Website', pick(brief.websites, disc.websites));

  if (Object.keys(solution).length) {
    out.push('### Solution đã duyệt');
    add('Tiêu đề', ctxText(solution.title, 200));
    add('Tổng quan', ctxText(solution.executive_overview, 450));
    add('Chiến lược', ctxText(solution.strategy, 600));
    const scope = ctxLines(solution.scope_items, 500);
    if (scope) out.push('Phạm vi:\n' + scope);
    const kpis = ctxLines(solution.kpis, 400);
    if (kpis) out.push('KPI:\n' + kpis);
    if (Array.isArray(solution.phases)) {
      const phases = solution.phases
        .map((p) => {
          const r = ctxRec(p);
          return '- ' + [ctxText(r.name, 100), ctxText(r.duration, 40)].filter(Boolean).join(' — ') + (Array.isArray(r.deliverables) ? ': ' + ctxText(r.deliverables, 240) : '');
        })
        .join('\n')
        .slice(0, 600);
      if (phases) out.push('Giai đoạn:\n' + phases);
    }
  }

  const sheet = ctxRec(ps.quote_sheet);
  if (Array.isArray(sheet.lines)) {
    const included = (sheet.lines as unknown[]).map(ctxRec).filter((l) => l.included === true);
    const byService = new Map<string, { count: number; amount: number }>();
    let total = 0;
    for (const l of included) {
      const snap = ctxRec(l.pricing_snapshot);
      const cat = ctxRec(snap.catalog_snapshot_json);
      const svc = ctxText(cat.service_name ?? cat.service ?? l.service_code ?? String(l.item_code ?? '').split('-')[0], 60) || 'Khác';
      const amount = (Number(snap.amount_vnd) || 0) * (Number(l.qty) || 1);
      total += amount;
      const cur = byService.get(svc) ?? { count: 0, amount: 0 };
      cur.count += 1;
      cur.amount += amount;
      byService.set(svc, cur);
    }
    if (included.length) {
      out.push('### Báo giá đã duyệt');
      out.push('- Số hạng mục tính phí: ' + included.length + (total ? ' · Tổng tạm tính: ' + Math.round(total).toLocaleString('vi-VN') + ' đ' : ''));
      const tasks = included
        .map((l) => ctxText(ctxRec(ctxRec(l.pricing_snapshot).catalog_snapshot_json).task, 90))
        .filter(Boolean);
      if (tasks.length) out.push('- Hạng mục: ' + tasks.slice(0, 30).join('; ').slice(0, 900));
    }
  }

  if (Object.keys(plan).length || Object.keys(sections).length) {
    out.push('### Marketing Plan');
    add('Mục tiêu', ctxText(plan.objectives, 400));
    const briefSec = ctxRec(ctxRec(sections.brief).content);
    add('Dịch vụ / giải pháp', ctxText(briefSec.solutions, 300));
    add('Thời gian', ctxText(briefSec.period, 60));
    const budget = ctxRec(ctxRec(sections.budget).content);
    if (Array.isArray(budget.resources)) {
      const rows = (budget.resources as unknown[])
        .map(ctxRec)
        .map((r) => ctxText(r.name, 80) + (r.amount ? ' (' + ctxText(r.amount, 40) + ')' : ''))
        .filter((x) => x.trim());
      if (rows.length) out.push('Ngân sách theo dịch vụ: ' + rows.join('; ').slice(0, 400));
    }
    const media = ctxRec(ctxRec(sections.media).content);
    if (Array.isArray(media.monthly_budget_rows)) {
      const rows = (media.monthly_budget_rows as unknown[])
        .map(ctxRec)
        .map((r) => ctxText(r.label, 80) + ': ' + (Number(r.amount_vnd) ? Number(r.amount_vnd).toLocaleString('vi-VN') + ' đ' : ''))
        .filter((x) => !x.endsWith(': '));
      if (rows.length) out.push(rows.join('; ').slice(0, 200));
    }
    const strategy = ctxRec(ctxRec(sections.strategy).content);
    const stratText = ctxText(strategy.summary ?? strategy.strategy ?? strategy.content, 400);
    if (stratText) add('Chiến lược plan', stratText);
  }

  let text = out.join('\n');
  if (text.length > maxChars) text = text.slice(0, maxChars - 1) + '…';
  return text;
}

/** Evidence prefix without doubling "AI" when staff_name already starts with "AI". */
export function aiStaffLabel(staffName: string): string {
  const n = String(staffName ?? '').trim();
  return /^ai\b/i.test(n) ? n : 'AI ' + n;
}

/** Detect lazy meta-summaries that describe a report instead of being the report. */
export function isShallowDeliverable(deliverable: string): boolean {
  const t = String(deliverable ?? '').trim();
  if (t.length < 900) return true;
  const headings = (t.match(/^#{2,3}\s+/gm) ?? []).length;
  if (headings < 2 && !/\|.*\|/.test(t)) return true;
  if (/^(báo cáo|tài liệu|nội dung)?\s*(chi tiết\s*)?(bao gồm|gồm có)\s*:/i.test(t) && t.length < 1500) return true;
  return false;
}

const LOGO_RE = /(^|[^a-z0-9])(logo|logos|biểu\s*trưng|bieu\s*trung|brand\s*mark|nhận\s*diện\s*thương\s*hiệu|nhan\s*dien\s*thuong\s*hieu|icon\s*thương\s*hiệu)(?![a-z0-9])/i;

/** Detect logo / brand-mark design tasks (title or notes). */
export function isLogoDesignTask(title: string, notes?: string | null): boolean {
  return LOGO_RE.test(String(title ?? '')) || LOGO_RE.test(String(notes ?? ''));
}

export const LOGO_STYLE_ANCHORS =
  'flat 2D vector logo, minimalist brand mark, centered on pure solid white background, clean crisp edges, professional Adobe Illustrator style, no mockup, no 3D render, no photograph, no cluttered background, no watermark, no random text';

const LOGO_NO_TEXT = 'no text, no letters, no words, no typography';

function ceoWantsMulticolor(reason?: string | null): boolean {
  const r = String(reason ?? '');
  if (/(không|đừng|bỏ|tránh)\s+(dùng\s+)?(nhiều màu|đa sắc|sặc sỡ)/i.test(r)) return false;
  return /(nhiều màu|đa sắc|đa màu|sặc sỡ|cầu vồng|multi-?colou?r|colou?rful|rainbow)/i.test(r);
}

/** Short ASCII text the CEO explicitly asked to put IN the logo (e.g. chữ "BEO"), else null. */
export function ceoRequestedLogoText(reason?: string | null): string | null {
  const r = String(reason ?? '');
  if (!/(chữ|chu|text|wordmark|letter|tên thương hiệu|brand name)/i.test(r)) return null;
  if (/(không|bỏ|đừng|ko|khong)\s+(cần\s+|có\s+|để\s+|ghi\s+|thêm\s+)?(chữ|text|tên)/i.test(r)) return null;
  const m = /["“'‘]([A-Za-z0-9][A-Za-z0-9 .&\-]{0,19})["”'’]/.exec(r);
  return m ? m[1].trim() : null;
}

/** Dedicated LLM instruction for logo tasks on the free image model (Pollinations Flux). */
export function buildLogoImagePromptInstruction(input: {
  title: string;
  brand: string;
  acceptanceCriteria?: string | null;
  returnReason?: string | null;
  projectContext?: string | null;
}): string {
  const wanted = ceoRequestedLogoText(input.returnReason);
  return [
    'You are a professional logo designer. Write ONE English image-generation prompt (max 380 characters) for the free Flux model to draw a LOGO for the brand "' + input.brand + '" (task: "' + input.title + '").',
    'Rules for the prompt:',
    '- Style: minimalist flat 2D vector logo, ONE single centered iconic emblem or friendly mascot that represents the brand\'s actual product/industry (e.g. a stylized boba/milk-tea cup or a cute cup mascot for a milk tea F&B brand). Clean bold geometric shapes or smooth vector linework.',
    ceoWantsMulticolor(input.returnReason)
      ? '- Colors: the CEO asked for a colorful logo, so a harmonious multicolor palette is allowed.'
      : '- Colors: maximum 2-3 harmonious brand colors, solid flat fills, no gradients.',
    '- Background: pure solid flat white (#FFFFFF), generous whitespace around the mark.',
    wanted
      ? '- The CEO explicitly requested the text "' + wanted + '": include ONLY that short clean uppercase ASCII word, nothing else written.'
      : '- ABSOLUTELY NO text, NO letters, NO words, NO Vietnamese words, NO brand name written in the image (symbol/emblem only).',
    '- No mockup, no 3D, no photo, no clutter, no watermark, no extra objects or decorations.',
    input.returnReason
      ? '- CEO REVISION REQUEST (follow exactly: motif, colors, style; it overrides defaults except the no-text rule unless exact text is requested): "' + String(input.returnReason).slice(0, 600) + '"'
      : '',
    input.acceptanceCriteria ? '- Acceptance criteria: "' + String(input.acceptanceCriteria).slice(0, 300) + '"' : '',
    '- Output ONLY the visual description; do not mention the brand name as text to draw.',
    input.projectContext ? 'Project context:\n' + String(input.projectContext).slice(0, 1500) : '',
    'Return JSON: {"image_prompt":string,"summary_vi":string}',
  ]
    .filter(Boolean)
    .join('\n');
}

/** Force clean-logo anchors onto the LLM prompt, strip text/letter requests, keep <= 550 chars. */
export function normalizeLogoImagePrompt(
  prompt: string,
  opts: { returnReason?: string | null; brand?: string | null } = {},
): string {
  const wanted = ceoRequestedLogoText(opts.returnReason);
  let p = String(prompt ?? '')
    .replace(/\s+/g, ' ')
    .replace(/^["'\s]+|["'\s]+$/g, '');
  p = p
    .split(/(?<=[.;,])\s+/)
    .filter((clause) => {
      if (wanted && clause.toUpperCase().includes(wanted.toUpperCase())) return true;
      const cleaned = clause.replace(/\bno (text|letters?|words?|typography)\b/gi, '');
      return !/\b(text|letters?|lettering|words?|wordmark|typograph\w*|caption|slogan|written|spelled|reads?|says)\b|\bbrand name\b|\blogo text\b|\bwith the name\b/i.test(cleaned);
    })
    .join(' ')
    .trim();
  const brand = String(opts.brand ?? '').trim();
  if (brand.length >= 2) {
    const esc = brand.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');
    p = p.replace(new RegExp('["“\'‘]?' + esc + '["”\'’]?', 'gi'), '').replace(/\s{2,}/g, ' ').trim();
  }
  p = p.replace(/[^\x00-\x7F]+/g, '').replace(/\s{2,}/g, ' ').replace(/\s+([,.;])/g, '$1').trim();
  if (!p) p = 'minimalist flat vector logo emblem';
  const tail =
    LOGO_STYLE_ANCHORS +
    (wanted ? ', the only text is "' + wanted.toUpperCase() + '" in clean bold uppercase sans-serif' : ', ' + LOGO_NO_TEXT);
  const budget = 550 - tail.length - 2;
  if (p.length > budget) {
    p = p.slice(0, budget);
    const cut = Math.max(p.lastIndexOf(','), p.lastIndexOf(' '));
    if (cut > budget * 0.6) p = p.slice(0, cut);
  }
  p = p.replace(/[,.;\s]+$/, '');
  return p + ', ' + tail;
}
