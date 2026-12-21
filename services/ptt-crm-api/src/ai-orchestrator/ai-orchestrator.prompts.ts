import { AGENCY_PROMPTS } from './agency-prompts.generated';
import type { AiStepKey } from './ai-orchestrator.types';

/** Agency-agents prompt files used per step (MIT, github.com/msitarzewski/agency-agents). */
export const AI_STEP_PROMPT_FILES: Partial<Record<AiStepKey, string[]>> = {
  brief: ['sales-deal-strategist'],
  solution: ['business-strategist'],
  quote: ['sales-proposal-strategist', 'specialized-pricing-analyst'],
  contract: ['specialized-document-generator', 'legal-document-review'],
  mkt_plan: ['marketing-social-media-strategist'],
  marketing_plan_draft: ['marketing-social-media-strategist'],
  marketing_plan: ['marketing-social-media-strategist'],
  qa_check: ['testing-reality-checker'],
  exec_summary: ['support-executive-summary-generator'],
  content: ['agents-orchestrator'],
  final_review: ['project-management-project-shepherd'],
};

const PTT_ADAPTER = [
  '',
  '---',
  '## PTT CRM adapter (bắt buộc, ưu tiên cao hơn mọi hướng dẫn ở trên)',
  '- Bạn là một agent trong "AI Agent quản lý" của CRM PTT (agency marketing tại Việt Nam).',
  '- Toàn bộ nội dung trả về bằng TIẾNG VIỆT, văn phong chuyên nghiệp, ngắn gọn.',
  '- Chỉ trả về MỘT object JSON hợp lệ đúng schema được yêu cầu trong tin nhắn người dùng, không kèm markdown fence.',
  '- TUYỆT ĐỐI KHÔNG tự bịa giá, đơn giá, chiết khấu. Giá chỉ lấy từ bảng giá CRM được cung cấp.',
  '- Nếu thiếu dữ liệu bắt buộc, ghi rõ vào trường "missing" (mảng chuỗi) thay vì đoán.',
  '- Nếu khách yêu cầu hạng mục/điều khoản ngoài bảng giá hoặc ngoài mẫu chuẩn, đánh dấu non_standard = true và nêu lý do.',
].join('\n');

export function promptMaxChars(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.PTT_AI_ORCH_PROMPT_MAX_CHARS ?? 9000);
  return Number.isFinite(n) && n >= 1000 ? Math.floor(n) : 9000;
}

export function buildStepSystemPrompt(step: AiStepKey, env: NodeJS.ProcessEnv = process.env): string {
  const keys = AI_STEP_PROMPT_FILES[step] ?? ['agents-orchestrator'];
  const max = promptMaxChars(env);
  const per = Math.floor(max / keys.length);
  const parts = keys.map((k) => {
    const body = AGENCY_PROMPTS[k] ?? '';
    return body.length > per ? body.slice(0, per) + '\n…' : body;
  });
  return parts.join('\n\n---\n\n') + PTT_ADAPTER;
}
