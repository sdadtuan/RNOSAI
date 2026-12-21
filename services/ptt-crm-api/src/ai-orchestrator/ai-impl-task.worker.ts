import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { LeadsContractPgRepository } from '../leads-contract/leads-contract-pg.repository';
import { ImplTaskService } from '../leads-contract/impl-task.service';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffNotificationsRepository } from '../staff-notifications/staff-notifications.repository';
import { selectImageGen } from '../video-sop/adapters/i-image-gen';
import { selectVideoGen } from '../video-sop/adapters/i-video-gen';
import {
  aiStaffLabel,
  buildDeliverableMarkdown,
  buildImplProjectContext,
  buildImplTaskSystemPrompt,
  buildLogoImagePromptInstruction,
  classifyImplTaskKind,
  isLogoDesignTask,
  normalizeLogoImagePrompt,
  isShallowDeliverable,
  imageAttachmentFormat,
  isMediaProviderConfigured,
  safeAttachmentFilename,
} from './ai-impl-task.util';
import { planProviderOrder } from './ai-failover.util';
import { AiOrchestratorLlmClient } from './ai-orchestrator-llm.client';
import { AiOrchestratorRepository } from './ai-orchestrator.repository';
import { AI_PROVIDERS, resolveStepProvider, type AiProvider } from './ai-provider.util';
import { isAiOrchWorkerEnabled } from './ai-orchestrator.worker';
import { onAiImplTaskWake } from './ai-orchestrator.events';

/**
 * Background worker for crm_impl_tasks assigned to active, ai_enabled AI staff.
 * Processes at most ONE task per tick to stay safely within Groq's 8k TPM limit.
 * Never approves or reviews tasks — every submission goes to CEO nghiệm thu.
 */
@Injectable()
export class AiImplTaskWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AiImplTaskWorker.name);
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private rerunRequested = false;
  private unsubscribeWake?: () => void;

  constructor(
    private readonly repo: AiOrchestratorRepository,
    private readonly orchLlm: AiOrchestratorLlmClient,
    private readonly implTasks: ImplTaskService,
    private readonly contractsPg: LeadsContractPgRepository,
    private readonly notifications: StaffNotificationsRepository,
  ) {}

  onModuleInit(): void {
    if (!isAiOrchWorkerEnabled() || process.env.NODE_ENV === 'test') {
      return;
    }
    const tickMs = Math.max(15_000, Number(process.env.PTT_AI_IMPL_TASK_TICK_MS ?? 45_000) || 45_000);
    this.unsubscribeWake = onAiImplTaskWake(() => {
      // CEO returned a task (Trả sửa) or similar: process right away instead of waiting for the next tick.
      setTimeout(() => void this.tick(), 300);
    });
    this.timer = setInterval(() => void this.tick(), tickMs);
    setTimeout(() => void this.tick(), 25_000);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.unsubscribeWake?.();
  }

  async tick(): Promise<number> {
    if (this.ticking) {
      this.rerunRequested = true;
      return 0;
    }
    this.ticking = true;
    let processed = 0;
    const seen = new Set<number>();
    try {
      // Drain up to 4 ready AI tasks per tick (one at a time to stay within Groq TPM).
      for (let i = 0; i < 4; i += 1) {
        const task = await this.repo.pickNextAiImplTask();
        if (!task) break;
        if (seen.has(Number(task.id))) break;
        seen.add(Number(task.id));
        await this.processOne(task);
        processed += 1;
      }
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      if (!/ECONNREFUSED|does not exist/i.test(msg)) this.logger.warn('impl-task tick failed: ' + msg);
    } finally {
      this.ticking = false;
      if (this.rerunRequested) {
        this.rerunRequested = false;
        setTimeout(() => void this.tick(), 300);
      }
    }
    return processed;
  }
  private buildAiUser(task: {
    user_id: string;
    staff_email: string;
    staff_name: string;
    position_id: number;
  }): StaffJwtPayload {
    const now = Math.floor(Date.now() / 1000);
    return {
      sub: task.user_id,
      email: task.staff_email,
      display_name: task.staff_name,
      position_id: task.position_id,
      token_type: 'access',
      iat: now,
      exp: now + 900,
    };
  }

  private async notifyCeoHandoff(leadId: number, title: string, body: string): Promise<void> {
    try {
      const ids = await this.contractsPg.ceoAuthUserIds();
      for (const uid of ids) {
        await this.notifications
          .create({
            user_id: uid,
            kind: 'ai_orchestrator',
            title,
            body: body.slice(0, 1000),
            link_href: `/crm/leads/${leadId}`,
            meta_json: { lead_id: leadId, ai_task_handoff: true },
          })
          .catch(() => undefined);
      }
    } catch {
      /* ignore */
    }
  }

  private async callCompactLlm(
    persona: string,
    roleId: string | null,
    userPrompt: string,
    stubJson: () => Record<string, unknown>,
    maxTokens = 1200,
  ): Promise<Record<string, unknown>> {
    const allowStub = ['1', 'true', 'yes'].includes(String(process.env.PTT_AI_ORCH_ALLOW_STUB ?? '').trim().toLowerCase());
    const settings = await this.repo.getSettings();
    const primary = resolveStepProvider('content', settings);
    const health = await this.repo.getProviderHealth();
    const { order } = planProviderOrder(primary, settings.provider_failover ?? [], health, Date.now());
    const systemPrompt = buildImplTaskSystemPrompt(persona, roleId);

    let lastErr: unknown = null;
    for (const p of order) {
      const cfg = await this.providerConfig(p, settings);
      if (!cfg.ok) continue;
      try {
        const res = await this.orchLlm.completeJson({
          provider: p,
          model: cfg.model,
          geminiKey: cfg.geminiKey,
          custom: cfg.customBaseUrl ? { baseUrl: cfg.customBaseUrl, apiKey: cfg.customKey } : null,
          systemPrompt,
          userContent: userPrompt,
          maxTokens,
          temperature: 0.3,
          timeoutMs: 90_000,
          stubJson,
        });
        return res.parsed;
      } catch (err) {
        lastErr = err;
      }
    }
    if (allowStub) return stubJson();
    throw lastErr ?? new Error('Chưa cấu hình AI provider để thực hiện công việc.');
  }

  private async providerConfig(
    p: AiProvider,
    settings: Awaited<ReturnType<AiOrchestratorRepository['getSettings']>>,
  ): Promise<{ ok: boolean; model: string; geminiKey: string | null; customBaseUrl: string | null; customKey: string | null }> {
    if (p === 'gemini') {
      const k = (await this.repo.getGeminiKey()).key;
      return { ok: Boolean(k), model: settings.gemini_model, geminiKey: k, customBaseUrl: null, customKey: null };
    }
    if (p === 'custom') {
      const baseUrl = String(settings.custom_base_url ?? '').trim();
      const key = await this.repo.getCustomKey();
      return { ok: Boolean(baseUrl && key), model: settings.custom_model, geminiKey: null, customBaseUrl: baseUrl || null, customKey: key };
    }
    return {
      ok: Boolean(this.orchLlm.openAiKeyPresent),
      model: settings.openai_model,
      geminiKey: null,
      customBaseUrl: null,
      customKey: null,
    };
  }

  private async loadProjectContext(leadId: number): Promise<{ text: string; brand: string }> {
    try {
      const src = await this.repo.loadImplProjectContextSource(leadId);
      const text = buildImplProjectContext(src);
      const m = /Thương hiệu \/ công ty: ([^\n]+)/.exec(text);
      return { text, brand: m ? m[1].trim() : '' };
    } catch {
      return { text: '', brand: '' };
    }
  }

  async processOne(task: NonNullable<Awaited<ReturnType<AiOrchestratorRepository['pickNextAiImplTask']>>>): Promise<void> {
    const aiUser = this.buildAiUser(task);
    if (task.status === 'CHO_NHAN') {
      await this.implTasks.accept(task.id, aiUser);
    } else if (task.status === 'CAN_SUA') {
      // Rework after "Trả sửa": mark it in progress while the AI works (task.return_reason is already loaded).
      await this.repo.markReturnedImplTaskInProgress(task.id);
    }

    const kind = classifyImplTaskKind(task);
    const hours = Math.max(0.5, Math.min(8, Number(task.planned_hours) || 1));
    const leadCtx = await this.repo.loadLeadContext(task.lead_id).catch(() => null);
    const projectCtx = await this.loadProjectContext(task.lead_id);
    const leadName = projectCtx.brand || String((leadCtx?.lead as Record<string, unknown> | undefined)?.full_name ?? `Lead #${task.lead_id}`);

    if (kind === 'image') {
      if (!isMediaProviderConfigured('image', process.env)) {
        const reason =
          'AI chưa cấu hình API tạo hình ảnh (PTT_VD_LEONARDO_API_KEY hoặc REPLICATE_API_TOKEN) và dịch vụ ảnh miễn phí đang tắt (PTT_FREE_IMAGE_FALLBACK=0) — bàn giao cho nhân sự thiết kế.';
        await this.repo.markImplTaskBlocker(task.id, reason);
        await this.implTasks.addLog(task.id, { log_type: 'note', note: reason }, aiUser).catch(() => undefined);
        await this.notifyCeoHandoff(task.lead_id, 'Task hình ảnh cần người xử lý / chuyển giao', `Lead #${task.lead_id} — ${task.title}: ${reason}`);
        return;
      }
      try {
        const isLogo = isLogoDesignTask(task.title, task.notes);
        const promptObj = await this.callCompactLlm(
          task.agent_persona,
          task.role_id,
          isLogo
            ? buildLogoImagePromptInstruction({
                title: task.title,
                brand: leadName,
                acceptanceCriteria: task.acceptance_criteria,
                returnReason: task.return_reason,
                projectContext: projectCtx.text,
              })
            : [
            `Viết prompt tiếng Anh (dưới 700 ký tự) cho mô hình sinh ảnh để tạo ra ĐÚNG sản phẩm thiết kế của đầu việc "${task.title}" cho thương hiệu "${leadName}".`,
            'Prompt phải nêu rõ: loại sản phẩm (ví dụ logo, banner, key visual), tên thương hiệu xuất hiện trên thiết kế nếu là logo, ngành hàng, sản phẩm chủ lực, đối tượng khách hàng, phong cách/màu sắc phù hợp thương hiệu, nền phù hợp.',
            `Tiêu chí nghiệm thu: "${task.acceptance_criteria}".`,
            task.return_reason ? `YÊU CẦU CHỈNH SỬA CỦA CEO (bắt buộc làm theo chính xác, ví dụ hình tượng, màu sắc, phong cách nét vẽ): "${task.return_reason}".` : '',
            'Bối cảnh dự án:\n' + projectCtx.text,
            'Trả về JSON: {"image_prompt":string,"summary_vi":string}',
          ].filter(Boolean).join('\n'),
          isLogo
            ? () => ({ image_prompt: 'minimalist flat vector logo, single centered iconic emblem representing the brand product', summary_vi: 'Đã tạo logo vector phẳng tối giản trên nền trắng.' })
            : () => ({ image_prompt: `Modern Vietnamese marketing visual for ${leadName}: ${task.title}`, summary_vi: 'Đã tạo hình ảnh theo yêu cầu.' }),
        );
        const gen = selectImageGen({
          PTT_VD_LEONARDO_API_KEY: process.env.PTT_VD_LEONARDO_API_KEY ?? '',
          REPLICATE_API_TOKEN: process.env.REPLICATE_API_TOKEN ?? '',
          PTT_FREE_IMAGE_FALLBACK: process.env.PTT_FREE_IMAGE_FALLBACK,
        });
        const imagePrompt = isLogo
          ? normalizeLogoImagePrompt(String(promptObj.image_prompt ?? ''), { returnReason: task.return_reason, brand: leadName })
          : String(promptObj.image_prompt ?? task.title).slice(0, 900);
        this.logger.log('impl image task #' + task.id + ' ' + (isLogo ? 'LOGO' : 'IMAGE') + ' prompt: ' + imagePrompt);
        const img = await gen.generate({
          prompt: imagePrompt,
          width: 1024,
          height: 1024,
        });
        await this.implTasks.submit(
          task.id,
          {
            hours,
            evidence_note: `[${aiStaffLabel(task.staff_name)} · ${img.provider}] ${String(promptObj.summary_vi ?? 'Đã tạo hình ảnh bàn giao chờ CEO nghiệm thu.')}${isLogo ? ' | Prompt logo: ' + imagePrompt : ''}`,
            attachments: [
              {
                name: safeAttachmentFilename(task.id, imageAttachmentFormat(img.buffer).ext),
                mime: imageAttachmentFormat(img.buffer).mime,
                data_base64: img.buffer.toString('base64'),
              },
            ],
          },
          aiUser,
        );
      } catch (err) {
        const reason = 'AI tạo hình ảnh gặp lỗi: ' + ((err as Error)?.message ?? String(err)) + ' — bàn giao người xử lý.';
        await this.repo.markImplTaskBlocker(task.id, reason);
        await this.notifyCeoHandoff(task.lead_id, 'Task hình ảnh AI bàn giao người', `Lead #${task.lead_id} — ${task.title}: ${reason}`);
      }
      return;
    }

    if (kind === 'video') {
      const startFrameMatch = /https?:\/\/\S+/i.exec(task.notes);
      if (!isMediaProviderConfigured('video', process.env) || !startFrameMatch) {
        const reason = !isMediaProviderConfigured('video', process.env)
          ? 'AI chưa cấu hình API tạo video (PTT_VD_KLING_API_KEY / PTT_VD_RUNWAY_API_KEY / PTT_VD_LEONARDO_API_KEY) — bàn giao cho Video Editor người hoặc chuyển giao việc.'
          : 'Tạo video AI cần ảnh keyframe (URL https:// trong ghi chú task) — bàn giao cho Video Editor người xử lý.';
        await this.repo.markImplTaskBlocker(task.id, reason);
        await this.implTasks.addLog(task.id, { log_type: 'note', note: reason }, aiUser).catch(() => undefined);
        await this.notifyCeoHandoff(task.lead_id, 'Task video cần người xử lý / chuyển giao', `Lead #${task.lead_id} — ${task.title}: ${reason}`);
        return;
      }
      try {
        const videoGen = selectVideoGen({
          PTT_VD_KLING_API_KEY: process.env.PTT_VD_KLING_API_KEY ?? '',
          PTT_VD_RUNWAY_API_KEY: process.env.PTT_VD_RUNWAY_API_KEY ?? '',
          PTT_VD_LEONARDO_API_KEY: process.env.PTT_VD_LEONARDO_API_KEY ?? '',
        });
        const job = await videoGen.enqueue({
          imageUrl: startFrameMatch[0],
          prompt: `${task.title}. ${task.acceptance_criteria}`.slice(0, 500),
          durationSec: 5,
        });
        let result: Awaited<ReturnType<typeof videoGen.poll>> = 'running';
        for (let i = 0; i < 12; i += 1) {
          await new Promise((r) => setTimeout(r, 5_000));
          result = await videoGen.poll(job.providerJobId);
          if (result !== 'running') break;
        }
        if (result === 'running') {
          throw new Error('Hết thời gian chờ render video (' + videoGen.providerName + ').');
        }
        await this.implTasks.submit(
          task.id,
          {
            hours,
            evidence_note: `[${aiStaffLabel(task.staff_name)} · ${result.provider}] Đã dựng video bàn giao chờ CEO nghiệm thu.`,
            attachments: [
              {
                name: safeAttachmentFilename(task.id, 'mp4'),
                mime: 'video/mp4',
                data_base64: result.buffer.toString('base64'),
              },
            ],
          },
          aiUser,
        );
      } catch (err) {
        const reason = 'AI tạo video gặp lỗi: ' + ((err as Error)?.message ?? String(err)) + ' — bàn giao người xử lý.';
        await this.repo.markImplTaskBlocker(task.id, reason);
        await this.notifyCeoHandoff(task.lead_id, 'Task video AI bàn giao người', `Lead #${task.lead_id} — ${task.title}: ${reason}`);
      }
      return;
    }

    // Default: text deliverable via LLM (compact prompt within Groq 8k TPM)
    try {
      const prompt = [
        `Khách hàng / thương hiệu: ${leadName} (Lead #${task.lead_id})`,
        `Đầu việc: ${task.title}${task.item_code ? ' [' + task.item_code + ']' : ''}${task.role_id ? ' · vai trò ' + task.role_id : ''}`,
        task.acceptance_criteria ? `Tiêu chí nghiệm thu: ${task.acceptance_criteria.slice(0, 800)}` : '',
        task.notes ? `Ghi chú: ${task.notes.slice(0, 600)}` : '',
        '',
        '## Bối cảnh dự án (dữ liệu thật từ CRM)',
        projectCtx.text || "(Chưa có dữ liệu Brief/Solution/Plan — hãy nêu rõ giả định.)",
        '',
        task.return_reason ? `YÊU CẦU CHỈNH SỬA CỦA CEO (CAN_SUA): ${task.return_reason.slice(0, 1200)}\nMở đầu deliverable bằng đề mục "## Phản hồi yêu cầu chỉnh sửa của CEO" và sửa triệt để từng ý.` : '',
        'Hãy viết SẢN PHẨM BÀN GIAO HOÀN CHỈNH, chi tiết, cụ thể cho khách hàng này (không mô tả báo cáo sẽ gồm những gì). Dùng đề mục ## / ### và bảng Markdown khi phù hợp.',
        'Trả về JSON đúng schema: {"summary":string,"deliverable":string,"checklist":string[]}',
      ]
        .filter((x) => x !== "")
        .join('\n');

      let out = await this.callCompactLlm(task.agent_persona, task.role_id, prompt, () => ({
        summary: `Đã hoàn thành đầu việc "${task.title}" (stub).`,
        deliverable: `Nội dung bàn giao cho "${task.title}" của ${leadName}.`,
        checklist: ['Đạt tiêu chí nghiệm thu', 'Sẵn sàng trình CEO nghiệm thu'],
      }), 3800);
      const allowStub = ['1', 'true', 'yes'].includes(String(process.env.PTT_AI_ORCH_ALLOW_STUB ?? '').trim().toLowerCase());
      if (!allowStub && isShallowDeliverable(String(out.deliverable ?? ''))) {
        // One stronger retry when the model returned a lazy meta-summary.
        const retry = await this.callCompactLlm(
          task.agent_persona,
          task.role_id,
          prompt + '\n\nLẦN TRƯỚC BẠN CHỈ VIẾT TÓM TẮT CHUNG CHUNG. Lần này phải viết ĐẦY ĐỦ nội dung chi tiết: ít nhất 5 đề mục ##, có bảng, số liệu/giả định rõ ràng, nội dung mẫu cụ thể cho thương hiệu ' + leadName + '.',
          () => out,
          3800,
        ).catch(() => out);
        if (String(retry.deliverable ?? "").length > String(out.deliverable ?? "").length) out = retry;
      }
      const md = buildDeliverableMarkdown({
        taskTitle: task.title,
        roleId: task.role_id,
        staffName: task.staff_name,
        summary: String(out.summary ?? ''),
        deliverable: String(out.deliverable ?? ''),
        checklist: Array.isArray(out.checklist) ? out.checklist.map(String).filter(Boolean) : [],
        returnReason: task.return_reason,
      });
      await this.implTasks.submit(
        task.id,
        {
          hours,
          evidence_note: `[${aiStaffLabel(task.staff_name)}] ${String(out.summary ?? 'Đã hoàn thành và nộp chờ CEO nghiệm thu.').slice(0, 1500)}`,
          attachments: [
            {
              name: safeAttachmentFilename(task.id, 'md'),
              mime: 'text/markdown',
              data_base64: Buffer.from(md, 'utf8').toString('base64'),
            },
          ],
        },
        aiUser,
      );
    } catch (err) {
      const reason = 'AI thực hiện công việc gặp lỗi: ' + ((err as Error)?.message ?? String(err)) + ' — bàn giao người xử lý.';
      await this.repo.markImplTaskBlocker(task.id, reason);
      await this.notifyCeoHandoff(task.lead_id, 'Task AI bàn giao người xử lý', `Lead #${task.lead_id} — ${task.title}: ${reason}`);
    }
  }
}
