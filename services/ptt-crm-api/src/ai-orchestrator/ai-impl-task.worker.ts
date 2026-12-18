import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { LeadsContractPgRepository } from '../leads-contract/leads-contract-pg.repository';
import { ImplTaskService } from '../leads-contract/impl-task.service';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffNotificationsRepository } from '../staff-notifications/staff-notifications.repository';
import { selectImageGen } from '../video-sop/adapters/i-image-gen';
import { selectVideoGen } from '../video-sop/adapters/i-video-gen';
import {
  buildDeliverableMarkdown,
  buildImplTaskSystemPrompt,
  classifyImplTaskKind,
  isMediaProviderConfigured,
  safeAttachmentFilename,
} from './ai-impl-task.util';
import { planProviderOrder } from './ai-failover.util';
import { AiOrchestratorLlmClient } from './ai-orchestrator-llm.client';
import { AiOrchestratorRepository } from './ai-orchestrator.repository';
import { AI_PROVIDERS, resolveStepProvider, type AiProvider } from './ai-provider.util';
import { isAiOrchWorkerEnabled } from './ai-orchestrator.worker';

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
    this.timer = setInterval(() => void this.tick(), tickMs);
    setTimeout(() => void this.tick(), 25_000);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    try {
      const task = await this.repo.pickNextAiImplTask();
      if (!task) return 0;
      await this.processOne(task);
      return 1;
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      if (!/ECONNREFUSED|does not exist/i.test(msg)) this.logger.warn('impl-task tick failed: ' + msg);
      return 0;
    } finally {
      this.ticking = false;
    }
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
          maxTokens: 1200,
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

  async processOne(task: NonNullable<Awaited<ReturnType<AiOrchestratorRepository['pickNextAiImplTask']>>>): Promise<void> {
    const aiUser = this.buildAiUser(task);
    if (task.status === 'CHO_NHAN') {
      await this.implTasks.accept(task.id, aiUser);
    }

    const kind = classifyImplTaskKind(task);
    const hours = Math.max(0.5, Math.min(8, Number(task.planned_hours) || 1));
    const leadCtx = await this.repo.loadLeadContext(task.lead_id).catch(() => null);
    const leadName = String((leadCtx?.lead as Record<string, unknown> | undefined)?.full_name ?? `Lead #${task.lead_id}`);

    if (kind === 'image') {
      if (!isMediaProviderConfigured('image', process.env)) {
        const reason =
          'AI chưa cấu hình API tạo hình ảnh (PTT_VD_LEONARDO_API_KEY hoặc REPLICATE_API_TOKEN) — bàn giao cho nhân sự thiết kế (hoặc cấu hình key rồi xóa blocker).';
        await this.repo.markImplTaskBlocker(task.id, reason);
        await this.implTasks.addLog(task.id, { log_type: 'note', note: reason }, aiUser).catch(() => undefined);
        await this.notifyCeoHandoff(task.lead_id, 'Task hình ảnh cần người xử lý / chuyển giao', `Lead #${task.lead_id} — ${task.title}: ${reason}`);
        return;
      }
      try {
        const promptObj = await this.callCompactLlm(
          task.agent_persona,
          task.role_id,
          `Tạo prompt tiếng Anh ngắn gọn (dưới 400 ký tự) để sinh hình ảnh marketing cho khách hàng "${leadName}". Công việc: "${task.title}". Tiêu chí: "${task.acceptance_criteria}".${task.return_reason ? ` Yêu cầu sửa: "${task.return_reason}".` : ''} Trả về JSON: {"image_prompt":string,"summary_vi":string}`,
          () => ({ image_prompt: `Modern Vietnamese marketing visual for ${leadName}: ${task.title}`, summary_vi: 'Đã tạo hình ảnh theo yêu cầu.' }),
        );
        const gen = selectImageGen({
          PTT_VD_LEONARDO_API_KEY: process.env.PTT_VD_LEONARDO_API_KEY ?? '',
          REPLICATE_API_TOKEN: process.env.REPLICATE_API_TOKEN ?? '',
        });
        const img = await gen.generate({
          prompt: String(promptObj.image_prompt ?? task.title).slice(0, 600),
          width: 1024,
          height: 1024,
        });
        await this.implTasks.submit(
          task.id,
          {
            hours,
            evidence_note: `[AI ${task.staff_name} · ${img.provider}] ${String(promptObj.summary_vi ?? 'Đã tạo hình ảnh bàn giao chờ CEO nghiệm thu.')}`,
            attachments: [
              {
                name: safeAttachmentFilename(task.id, 'png'),
                mime: 'image/png',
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
            evidence_note: `[AI ${task.staff_name} · ${result.provider}] Đã dựng video bàn giao chờ CEO nghiệm thu.`,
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
        `Khách hàng: ${leadName} (Lead #${task.lead_id})`,
        `Đầu việc: ${task.title}${task.item_code ? ' [' + task.item_code + ']' : ''}`,
        task.acceptance_criteria ? `Tiêu chí nghiệm thu: ${task.acceptance_criteria.slice(0, 600)}` : '',
        task.notes ? `Ghi chú: ${task.notes.slice(0, 600)}` : '',
        task.return_reason ? `YÊU CẦU CHỈNH SỬA (CAN_SUA): ${task.return_reason.slice(0, 600)} — sửa triệt để yêu cầu này.` : '',
        'Trả về JSON đúng schema: {"summary":string,"deliverable":string,"checklist":string[]}',
      ]
        .filter(Boolean)
        .join('\n');

      const out = await this.callCompactLlm(task.agent_persona, task.role_id, prompt, () => ({
        summary: `Đã hoàn thành đầu việc "${task.title}" (stub).`,
        deliverable: `Nội dung bàn giao cho "${task.title}" của ${leadName}.`,
        checklist: ['Đạt tiêu chí nghiệm thu', 'Sẵn sàng trình CEO nghiệm thu'],
      }));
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
          evidence_note: `[AI ${task.staff_name}] ${String(out.summary ?? 'Đã hoàn thành và nộp chờ CEO nghiệm thu.').slice(0, 1500)}`,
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
