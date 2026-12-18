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

/** Compact system prompt for a role-specific AI staff member (kept short to fit Groq 8k TPM). */
export function buildImplTaskSystemPrompt(persona: string, roleId?: string | null): string {
  const key = String(persona ?? '').trim();
  const agency = AGENCY_PROMPTS[key];
  const base = agency
    ? agency.slice(0, 1200)
    : ROLE_PERSONA_VI[key] || `Bạn là nhân sự AI chuyên trách vai trò ${roleId || 'Marketing'} tại PTT Agency.`;
  return [
    base,
    '',
    'Quy tắc PTT CRM:',
    '- Trả lời hoàn toàn bằng TIẾNG VIỆT, rõ ràng, sát brief và tiêu chí nghiệm thu.',
    '- Trả về MỘT JSON object hợp lệ duy nhất đúng schema, không kèm markdown fence.',
    '- Không bịa số liệu tài chính/giá; không tự duyệt công việc (sản phẩm sẽ nộp lên CEO nghiệm thu).',
  ].join('\n');
}

const VIDEO_RE = /\b(video|clip|reel|reels|tiktok\s*video|shorts|tvc|motion|dựng\s*phim|quay\s*dựng|edit\s*video)\b/i;
const IMAGE_RE = /\b(banner|poster|key\s*visual|\bkv\b|thiết\s*kế\s*ảnh|thiết\s*kế\s*hình|hình\s*ảnh|graphic|visual|thumbnail|infographic|ảnh\s*ads|ảnh\s*bài\s*đăng)\b/i;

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
    return leonardo || flux;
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
export function safeAttachmentFilename(taskId: number, ext: string): string {
  const cleanExt = ext.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'md';
  return `ai-task-${taskId}-deliverable.${cleanExt}`;
}
