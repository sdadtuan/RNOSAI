'use strict';
/**
 * DEMO (local only): run all 11 agency-agents prompt agents end to end on a DUMMY "TEST" deal.
 * - No database access at all. Reads the OpenAI key from services/ptt-crm-api/.env (never printed).
 * - Each agent gets its own agency-agents prompt + the PTT Vietnamese adapter, and receives the
 *   outputs of the previous agents (chain), mirroring the AI Agent quản lý flow.
 * - Outputs: data/ai-agent-demo/<timestamp>/NN-<agent>.json + .md, plus SUMMARY.md.
 *
 * Usage (from repo root):
 *   node scripts/demo-ai-agents-local.js [--model gpt-6.3-astra] [--max-tokens 5000]
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const API_DIR = path.join(ROOT, 'services', 'ptt-crm-api');
const PROMPT_DIR = path.join(API_DIR, 'src', 'ai-orchestrator', 'prompts', 'agency-agents');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const MODEL = arg('model', 'gpt-6.3-astra');
const MAX_TOKENS = Number(arg('max-tokens', 5000)) || 5000;
const TIMEOUT_MS = 240000;

function loadEnv() {
  const env = {};
  const p = path.join(API_DIR, '.env');
  if (!fs.existsSync(p)) return env;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m) env[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return env;
}
const ENV = loadEnv();
const API_KEY = process.env.AI_LLM_API_KEY || ENV.AI_LLM_API_KEY || process.env.PTT_AI_LLM_API_KEY || ENV.PTT_AI_LLM_API_KEY || '';
const BASE_URL = (process.env.PTT_AI_LLM_BASE_URL || ENV.PTT_AI_LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');

function isReasoning(model) {
  const m = String(model).toLowerCase();
  return /^(gpt-5|gpt-6|o1|o3|o4)/.test(m) && !m.includes('chat');
}

function stripFrontMatter(text) {
  const t = text.replace(/\r\n/g, '\n');
  if (t.startsWith('---\n')) {
    const end = t.indexOf('\n---', 4);
    if (end > 0) return t.slice(end + 4).replace(/^\n+/, '');
  }
  return t;
}
function loadPrompt(key) {
  const body = stripFrontMatter(fs.readFileSync(path.join(PROMPT_DIR, key + '.md'), 'utf8'));
  return body.length > 9000 ? body.slice(0, 9000) + '\n…' : body;
}

const PTT_ADAPTER = [
  '',
  '---',
  '## PTT CRM adapter (bắt buộc, ưu tiên cao hơn mọi hướng dẫn ở trên)',
  '- Bạn là một agent trong "AI Agent quản lý" của CRM PTT (agency marketing tại Việt Nam).',
  '- Toàn bộ nội dung trả về bằng TIẾNG VIỆT, văn phong chuyên nghiệp, ngắn gọn.',
  '- Chỉ trả về MỘT object JSON hợp lệ đúng schema được yêu cầu trong tin nhắn người dùng, không kèm markdown fence.',
  '- TUYỆT ĐỐI KHÔNG tự bịa giá, đơn giá, chiết khấu. Giá chỉ lấy từ bảng giá CRM được cung cấp.',
  '- Nếu thiếu dữ liệu bắt buộc, ghi rõ vào trường "missing" (mảng chuỗi) thay vì đoán.',
  '- Đây là dữ liệu DEMO/TEST giả lập, không phải khách hàng thật.',
].join('\n');

// ---- Dummy TEST deal (fake, no real customer data) ----
const DEAL = {
  marker: 'TEST — DEMO AI AGENT — DỮ LIỆU GIẢ',
  lead: {
    full_name: '[TEST] Công ty TNHH Cà Phê Demo ABC',
    industry: 'F&B — chuỗi cà phê (giả lập)',
    phone: '0900-000-TEST',
    email: 'test-demo@example.invalid',
    status: 'chot',
    note: 'Khách TEST muốn tăng nhận diện thương hiệu và lượng khách đến 3 cửa hàng tại TP.HCM trong 3 tháng. Ngân sách dự kiến khoảng 60–80 triệu/tháng.',
  },
  presales: {
    service_slug: 'facebook-ads',
    needs: 'Quảng cáo Facebook/Instagram, quản lý fanpage, sản xuất content và video ngắn, báo cáo hiệu quả hằng tháng.',
    budget_hint: '60-80 triệu/tháng (ngân sách marketing tổng, bao gồm phí dịch vụ)',
    timeline: 'Bắt đầu trong 2 tuần, chạy 3 tháng',
    decision_maker: 'Giám đốc điều hành (giả lập)',
  },
};

// DEMO price list (fake, stands in for the CRM price list; the AI must not invent prices).
const DEMO_PRICE_LIST = {
  note: 'BẢNG GIÁ DEMO (giả lập, chỉ dùng cho demo) — giá VNĐ/tháng, chưa VAT',
  tiers: {
    basic: { monthly_vnd: 25000000, includes: ['Quản lý fanpage (12 bài/tháng)', 'Facebook Ads setup + tối ưu', 'Báo cáo tháng'] },
    standard: { monthly_vnd: 45000000, includes: ['Quản lý fanpage (20 bài/tháng)', 'Facebook + Instagram Ads', '4 video ngắn/tháng', 'Thiết kế hình ảnh', 'Báo cáo tháng + họp review'] },
    premium: { monthly_vnd: 70000000, includes: ['Quản lý fanpage (30 bài/tháng)', 'Đa kênh Ads', '8 video ngắn/tháng', 'Thiết kế + chụp ảnh', 'Kế hoạch Marketing chiến lược', 'Báo cáo tuần'] },
  },
};
function demoQuoteFromTier(tier) {
  const t = DEMO_PRICE_LIST.tiers[tier] || DEMO_PRICE_LIST.tiers.standard;
  return {
    package_tier: DEMO_PRICE_LIST.tiers[tier] ? tier : 'standard',
    monthly_vnd: t.monthly_vnd,
    months: 3,
    total_vnd: t.monthly_vnd * 3,
    lines: t.includes.map((x) => ({ item: x })),
    price_source: 'demo_price_list',
  };
}

const CONTRACT_TEMPLATE_NOTE = 'MẪU HỢP ĐỒNG CHUẨN PTT (tóm tắt cho demo): hợp đồng dịch vụ marketing; thanh toán 50% khi ký, 50% cuối mỗi tháng; thời hạn theo báo giá; hai bên chấm dứt báo trước 30 ngày; bảo mật thông tin; nghiệm thu theo báo cáo tháng.';

const AGENTS = [
  { key: 'sales-deal-strategist', step: 'brief',
    task: 'Tóm tắt brief khách hàng vừa chốt: nhu cầu, mục tiêu, ngân sách dự kiến, dịch vụ quan tâm, timeline, người quyết định, rủi ro.',
    schema: '{"customer_name":string,"industry":string,"needs":string[],"goals":string[],"budget_hint":string,"services_interested":string[],"timeline":string,"decision_makers":string[],"risks":string[],"special_requests":string[],"missing":string[],"blocking":boolean}',
    input: () => ({ lead: DEAL.lead, presales: DEAL.presales }) },
  { key: 'business-strategist', step: 'solution',
    task: 'Đề xuất giải pháp marketing tổng thể cho khách (chiến lược, kênh, phạm vi dịch vụ, lộ trình, KPI). Không nêu giá.',
    schema: '{"title":string,"executive_overview":string,"strategy":string,"channels":string[],"scope_items":string[],"phases":[{"name":string,"duration":string,"deliverables":string[]}],"kpis":[{"name":string,"target":string}],"assumptions":string[],"missing":string[],"blocking":boolean}',
    input: (o) => ({ brief: o['sales-deal-strategist'] }) },
  { key: 'sales-proposal-strategist', step: 'quote (đề xuất)',
    task: 'Xây dựng cấu trúc đề xuất báo giá thuyết phục cho khách dựa trên giải pháp và brief; chọn gói phù hợp trong BẢNG GIÁ DEMO. KHÔNG đưa ra con số giá ngoài bảng giá.',
    schema: '{"package_tier":"basic|standard|premium","proposal_narrative":string,"value_arguments":string[],"objections_and_answers":[{"objection":string,"answer":string}],"non_standard":boolean,"non_standard_reasons":string[]}',
    input: (o) => ({ brief: o['sales-deal-strategist'], solution: o['business-strategist'], price_list: DEMO_PRICE_LIST }) },
  { key: 'specialized-pricing-analyst', step: 'quote (phân tích giá)',
    task: 'Phân tích lựa chọn gói giá: đối chiếu phạm vi giải pháp với BẢNG GIÁ DEMO, xác nhận gói và tổng giá trị lấy nguyên từ bảng giá. KHÔNG tự bịa giá. Nếu cần hạng mục ngoài bảng giá → non_standard=true.',
    schema: '{"recommended_tier":"basic|standard|premium","rationale":string,"monthly_vnd_from_price_list":number,"total_vnd_from_price_list":number,"scope_fit":string,"risks":string[],"non_standard":boolean,"non_standard_reasons":string[]}',
    input: (o) => ({ brief: o['sales-deal-strategist'], solution: o['business-strategist'], proposal: o['sales-proposal-strategist'], price_list: DEMO_PRICE_LIST }) },
  { key: 'specialized-document-generator', step: 'contract (soạn)',
    task: 'Soạn các điều khoản chính cho hợp đồng dựa trên MẪU HỢP ĐỒNG CHUẨN PTT (không viết lại toàn bộ mẫu).',
    schema: '{"contract_title":string,"scope_summary":string,"key_terms":string[],"payment_terms":string,"duration":string}',
    input: (o) => ({ brief: o['sales-deal-strategist'], solution: o['business-strategist'], quote: quoteOf(o), contract_template: CONTRACT_TEMPLATE_NOTE }) },
  { key: 'legal-document-review', step: 'contract (rà soát)',
    task: 'Rà soát rủi ro pháp lý của điều khoản hợp đồng nháp so với mẫu chuẩn. Nếu khách cần điều khoản ngoài mẫu chuẩn → custom_clauses_required=true.',
    schema: '{"review_summary":string,"risks":string[],"suggested_fixes":string[],"custom_clauses_required":boolean,"custom_clause_reasons":string[]}',
    input: (o) => ({ contract_draft: o['specialized-document-generator'], quote: quoteOf(o), contract_template: CONTRACT_TEMPLATE_NOTE }) },
  { key: 'marketing-social-media-strategist', step: 'marketing_plan_draft',
    task: 'Lập Kế hoạch Marketing cho dự án theo đúng các mục của Marketing Plan trong CRM.',
    schema: '{"brief":{"goals":string,"scope":string},"research":{"market":string,"insights":string},"strategy":{"direction":string,"phases":string},"content":{"pillars":string,"topics":string},"media":{"channels":string,"monthly_budgets":string},"crm_conversion":{"funnel":string,"sla":string},"work_plan":{"items":[{"task":string,"owner_role":string,"due":string}]},"budget":{"explanation":string},"kpi":{"kpis":[{"name":string,"target":string}]},"review":{"submission_notes":string},"content_ideas":[{"title":string,"format":"social_post|carousel|video_script","key_message":string}]}',
    input: (o) => ({ brief: o['sales-deal-strategist'], solution: o['business-strategist'], quote: quoteOf(o), contract: o['specialized-document-generator'] }) },
  { key: 'testing-reality-checker', step: 'qa_check',
    task: 'Kiểm tra chéo gói trước khi trình CEO: giải pháp khớp brief? báo giá khớp phạm vi (giá lấy từ bảng giá, không được sửa)? HĐ khớp báo giá? Kế hoạch Marketing khả thi? Chỉ đưa vào blocking_issues những lỗi nghiêm trọng.',
    schema: '{"pass":boolean,"blocking_issues":string[],"warnings":string[],"score":number}',
    input: (o) => ({ brief: o['sales-deal-strategist'], solution: o['business-strategist'], quote: quoteOf(o), contract: o['specialized-document-generator'], legal_review: o['legal-document-review'], marketing_plan: o['marketing-social-media-strategist'] }) },
  { key: 'support-executive-summary-generator', step: 'exec_summary',
    task: 'Viết bản tóm tắt 1 trang cho CEO để duyệt gói: khách, giải pháp, báo giá (con số lấy nguyên từ quote.total_vnd), HĐ, kế hoạch marketing, rủi ro, đề xuất.',
    schema: '{"headline":string,"summary_markdown":string,"decision_points":string[],"risks":string[],"recommendation":string}',
    input: (o) => ({ brief: o['sales-deal-strategist'], solution: o['business-strategist'], quote: quoteOf(o), contract: o['specialized-document-generator'], marketing_plan: o['marketing-social-media-strategist'], qa: o['testing-reality-checker'] }) },
  { key: 'agents-orchestrator', step: 'content (điều phối sản xuất sau khi CEO duyệt)',
    task: 'CEO đã DUYỆT gói (giả lập cho demo). Lập kế hoạch điều phối sản xuất content/hình ảnh/video từ các content_ideas trong kế hoạch marketing: phân việc cho agent content, design, video; thứ tự; tiêu chí QA.',
    schema: '{"production_plan":[{"idea_title":string,"format":string,"assigned_agent":"content|design|video","brief_for_agent":string,"due":string}],"sequence":string[],"qa_criteria":string[],"risks":string[]}',
    input: (o) => ({ ceo_decision: 'approve (DEMO)', marketing_plan: o['marketing-social-media-strategist'], exec_summary: o['support-executive-summary-generator'] }) },
  { key: 'project-management-project-shepherd', step: 'final_review (chuẩn bị duyệt cuối)',
    task: 'Chuẩn bị hồ sơ duyệt cuối cho CEO/Leader: tổng hợp tiến độ, sản phẩm dự kiến bàn giao, các điểm cần kiểm tra, rủi ro còn lại, đề xuất hoàn tất dự án hay không.',
    schema: '{"status_summary":string,"deliverables":string[],"checklist_for_reviewer":string[],"open_risks":string[],"recommendation":string}',
    input: (o) => ({ brief: o['sales-deal-strategist'], quote: quoteOf(o), marketing_plan: o['marketing-social-media-strategist'], production_plan: o['agents-orchestrator'] }) },
];

function quoteOf(o) {
  const pricing = o['specialized-pricing-analyst'] || {};
  const proposal = o['sales-proposal-strategist'] || {};
  const tier = String(pricing.recommended_tier || proposal.package_tier || 'standard').toLowerCase();
  return { ...demoQuoteFromTier(tier), rationale: pricing.rationale || '', narrative: proposal.proposal_narrative || '' };
}

function parseJsonLoose(text) {
  let t = String(text || '').trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(t); } catch (_) {}
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch (_) {} }
  return null;
}

async function callModel(systemPrompt, userContent, maxTokens) {
  const body = {
    model: MODEL,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
  };
  if (isReasoning(MODEL)) body.max_completion_tokens = maxTokens;
  else { body.max_tokens = maxTokens; body.temperature = 0.3; }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const t0 = Date.now();
  try {
    const res = await fetch(BASE_URL + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    if (!res.ok) {
      const msg = json && json.error ? json.error.message : text.slice(0, 300);
      return { ok: false, status: res.status, error: 'HTTP ' + res.status + ': ' + msg, latency_ms: Date.now() - t0 };
    }
    const choice = json && json.choices && json.choices[0];
    return {
      ok: true,
      status: res.status,
      content: choice && choice.message ? choice.message.content : '',
      finish_reason: choice ? choice.finish_reason : null,
      usage: (json && json.usage) || {},
      latency_ms: Date.now() - t0,
    };
  } catch (err) {
    return { ok: false, status: 0, error: String(err && err.message ? err.message : err), latency_ms: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}

function excerpt(parsed, raw) {
  const src = parsed ? JSON.stringify(parsed, null, 0) : String(raw || '');
  return src.length > 420 ? src.slice(0, 420) + '…' : src;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

async function main() {
  if (!API_KEY) {
    console.error('No OpenAI key found (AI_LLM_API_KEY / PTT_AI_LLM_API_KEY).');
    process.exit(2);
  }
  if (typeof fetch !== 'function') {
    console.error('This script needs Node 18+ (global fetch). Node: ' + process.version);
    process.exit(2);
  }
  const outDir = path.join(ROOT, 'data', 'ai-agent-demo', stamp());
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, '00-test-deal.json'), JSON.stringify({ deal: DEAL, price_list: DEMO_PRICE_LIST, model: MODEL, max_tokens: MAX_TOKENS }, null, 2));
  const outputs = {};
  const results = [];
  for (let i = 0; i < AGENTS.length; i++) {
    const a = AGENTS[i];
    const nn = String(i + 1).padStart(2, '0');
    const systemPrompt = loadPrompt(a.key) + PTT_ADAPTER;
    const userContent = [
      'NHIỆM VỤ: ' + a.task,
      'SCHEMA JSON BẮT BUỘC: ' + a.schema,
      'DỮ LIỆU (JSON) — ' + DEAL.marker + ': ' + JSON.stringify(a.input(outputs)),
    ].join('\n\n');
    let r = await callModel(systemPrompt, userContent, MAX_TOKENS);
    let retried = false;
    if (r.ok && r.finish_reason === 'length' && !parseJsonLoose(r.content)) {
      retried = true;
      r = await callModel(systemPrompt, userContent, MAX_TOKENS * 2);
    }
    const parsed = r.ok ? parseJsonLoose(r.content) : null;
    const ok = Boolean(r.ok && parsed);
    if (ok) outputs[a.key] = parsed;
    const usage = r.usage || {};
    const rec = {
      index: i + 1,
      agent: a.key,
      step: a.step,
      ok,
      status: r.status,
      finish_reason: r.finish_reason || null,
      retried,
      error: r.ok ? (parsed ? null : 'Không parse được JSON') : r.error,
      latency_ms: r.latency_ms,
      prompt_tokens: usage.prompt_tokens || 0,
      completion_tokens: usage.completion_tokens || 0,
      reasoning_tokens: usage.completion_tokens_details ? usage.completion_tokens_details.reasoning_tokens || 0 : 0,
      total_tokens: usage.total_tokens || 0,
      excerpt: excerpt(parsed, r.content),
    };
    results.push(rec);
    fs.writeFileSync(path.join(outDir, nn + '-' + a.key + '.json'), JSON.stringify({ meta: rec, task: a.task, schema: a.schema, output: parsed, raw: r.content || null }, null, 2));
    fs.writeFileSync(path.join(outDir, nn + '-' + a.key + '.md'),
      '# ' + nn + '. ' + a.key + ' — ' + a.step + '\n\n' + DEAL.marker + '\n\n- Trạng thái: ' + (ok ? 'OK' : 'LỖI: ' + rec.error) +
      '\n- Model: ' + MODEL + '\n- Tokens: in ' + rec.prompt_tokens + ' / out ' + rec.completion_tokens + ' (reasoning ' + rec.reasoning_tokens + ')\n- Thời gian: ' + rec.latency_ms + ' ms\n\n## Output\n\n```json\n' +
      JSON.stringify(parsed ?? r.content ?? null, null, 2) + '\n```\n');
    console.log(nn, a.key, ok ? 'OK' : 'FAIL', rec.total_tokens + ' tok', rec.latency_ms + ' ms', rec.error || '');
  }
  const quote = quoteOf(outputs);
  fs.writeFileSync(path.join(outDir, '04b-demo-quote-from-price-list.json'), JSON.stringify(quote, null, 2));
  const sum = results.reduce((s, r) => ({ p: s.p + r.prompt_tokens, c: s.c + r.completion_tokens, t: s.t + r.total_tokens, ms: s.ms + r.latency_ms }), { p: 0, c: 0, t: 0, ms: 0 });
  const lines = [
    '# DEMO AI Agent quản lý — 11 agency-agents',
    '',
    '**' + DEAL.marker + '** — không ghi vào database, không dùng dữ liệu khách thật.',
    '',
    '- Thời gian chạy: ' + new Date().toLocaleString('vi-VN') + ' (giờ máy)',
    '- Model: ' + MODEL,
    '- Kết quả: ' + results.filter((r) => r.ok).length + '/' + results.length + ' agent OK',
    '- Tokens: vào ' + sum.p + ', ra ' + sum.c + ', tổng ' + sum.t,
    '- Tổng thời gian gọi AI: ' + Math.round(sum.ms / 1000) + ' s',
    '- Báo giá demo (từ bảng giá demo): gói ' + quote.package_tier + ', ' + quote.monthly_vnd.toLocaleString('vi-VN') + ' đ/tháng × 3 = ' + quote.total_vnd.toLocaleString('vi-VN') + ' đ',
    '',
    '| # | Agent | Bước | Kết quả | Tokens vào/ra | ms |',
    '|---|---|---|---|---|---|',
    ...results.map((r) => '| ' + r.index + ' | ' + r.agent + ' | ' + r.step + ' | ' + (r.ok ? 'OK' : 'LỖI: ' + r.error) + ' | ' + r.prompt_tokens + '/' + r.completion_tokens + ' | ' + r.latency_ms + ' |'),
    '',
    '## Trích đoạn',
    '',
    ...results.flatMap((r) => ['### ' + r.index + '. ' + r.agent, '', '> ' + r.excerpt.replace(/\n/g, ' '), '']),
  ];
  fs.writeFileSync(path.join(outDir, 'SUMMARY.md'), lines.join('\n'));
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify({ model: MODEL, results, totals: sum }, null, 2));
  console.log('OUT_DIR', outDir);
  console.log('OK_COUNT', results.filter((r) => r.ok).length, '/', results.length, 'TOKENS', JSON.stringify(sum));
}

main().catch((err) => {
  console.error(err && err.message ? err.message : err);
  process.exit(1);
});
