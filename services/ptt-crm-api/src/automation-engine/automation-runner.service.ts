import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { BudgetCap, BudgetProvider, evaluateBudget, statusAfterBudget } from './budget-guard.util';
import { retryDelayMs } from './engine-policy.util';
import { estimatedCostUsd, isBillableNode, planNode } from './node-plan.util';
import { StaffNotificationsRepository } from '../staff-notifications/staff-notifications.repository';
import { SeoLinkRepository } from '../seo-agent/seo-link.repository';
import { AutomationEngineRepository, EngineExecutionRow } from './automation-engine.repository';
import { SEO_NODE_EXECUTOR, SeoNodeExecutor } from './seo-node.port';
import { webhookHostAllowed } from './webhook-url.util';
import { translateSeoJobError } from '../seo-agent/seo-serp-fallback';

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

@Injectable()
export class AutomationRunnerService {
  private readonly logger = new Logger(AutomationRunnerService.name);

  constructor(
    private readonly repo: AutomationEngineRepository,
    private readonly notifications: StaffNotificationsRepository,
    @Optional() @Inject(SEO_NODE_EXECUTOR) private readonly seoNodes?: SeoNodeExecutor,
    @Optional() private readonly links?: SeoLinkRepository,
  ) {}

  async run(executionId: string): Promise<void> {
    const execution = await this.repo.getExecution(executionId);
    if (!execution || TERMINAL.has(execution.status)) return;
    const workflow = await this.repo.findWorkflow(execution.workflow_id);
    if (!workflow || workflow.status !== 'active') {
      await this.repo.markExecution(executionId, { status: 'cancelled', error: 'workflow_not_active', ended: true });
      return;
    }
    const nodes = await this.repo.listNodes(workflow.id);
    let currentKey: string | null = execution.current_node_key ?? nodes[0]?.node_key ?? null;
    await this.repo.markExecution(executionId, { status: 'running', currentNodeKey: currentKey, started: true });

    for (let hop = 0; hop < 25; hop += 1) {
      const nodeKey = currentKey;
      if (!nodeKey) break;
      const node = nodes.find((item) => item.node_key === nodeKey);
      if (!node) {
        await this.finish(executionId, 'failed', currentKey, 'node_missing');
        return;
      }
      const attempt = await this.repo.nextAttempt(executionId, node.node_key);
      const plan = planNode(node, execution.context_json);
      if (isBillableNode(node.config_json)) {
        const provider = String(node.config_json.provider ?? 'other') as BudgetProvider;
        const blocked = await this.budgetBlock(
          execution,
          provider,
          estimatedCostUsd(node.config_json),
          plan.kind === 'seo',
        );
        if (blocked) {
          const waiting = statusAfterBudget(blocked);
          await this.repo.insertStep({
            executionId,
            nodeKey: node.node_key,
            nodeType: node.node_type,
            attempt,
            status: waiting,
            input: node.config_json,
            output: { reason: blocked.reason, tier: blocked.tier },
            error: blocked.reason,
          });
          await this.repo.markExecution(executionId, {
            status: waiting,
            currentNodeKey: node.node_key,
            error: blocked.reason,
          });
          return;
        }
      }
      if (plan.kind === 'not_implemented') {
        await this.repo.insertStep({
          executionId,
          nodeKey: node.node_key,
          nodeType: node.node_type,
          attempt,
          status: 'not_implemented',
          input: node.config_json,
          output: { node_type: plan.nodeType },
          error: 'not_implemented',
        });
        await this.finish(executionId, 'failed', node.node_key, 'not_implemented');
        return;
      }
      if (plan.kind === 'invalid') {
        await this.failOrRetry(execution, node.node_key, node.node_type, node.config_json, attempt, plan.error);
        return;
      }
      if (plan.kind === 'delay') {
        await this.repo.insertStep({
          executionId,
          nodeKey: node.node_key,
          nodeType: node.node_type,
          attempt,
          status: 'waiting',
          input: node.config_json,
          output: { delay_seconds: plan.delaySeconds },
        });
        await this.repo.markExecution(executionId, { status: 'waiting', currentNodeKey: plan.nextKey });
        await this.repo.enqueue(executionId, plan.delaySeconds);
        return;
      }
      if (plan.kind === 'approval') {
        const hours = await this.repo.approvalTtlHours();
        const expires = new Date(Date.now() + hours * 3600 * 1000);
        const userIds = await this.repo.approverUserIds();
        const proposalIds = Array.isArray(execution.context_json.seo_proposal_ids) ? execution.context_json.seo_proposal_ids.map(String) : [];
        const approvalIds: string[] = [];
        if (this.links) {
          for (const itemId of proposalIds) {
            const kind = await this.links.itemKind(itemId);
            if (kind !== 'proposal' && kind !== 'report') continue;
            const approvalId = await this.links.ensureApproval(itemId, node.node_key);
            if (approvalId) approvalIds.push(approvalId);
          }
        }
        if (!approvalIds.length) {
          const payload = { ...execution.context_json };
          const pointed = payload.seo_item_id ? String(payload.seo_item_id) : '';
          if (pointed && this.links && (await this.links.itemKind(pointed)) === 'alert') delete payload.seo_item_id;
          approvalIds.push(await this.repo.insertApproval({
            executionId,
            nodeKey: node.node_key,
            customerId: execution.customer_id,
            projectId: execution.project_id,
            title: plan.title,
            summary: plan.summary,
            payload,
            requestedBy: null,
            expiresAt: expires,
          }));
        }
        for (const approvalId of approvalIds) {
          for (const userId of userIds) {
            await this.notifications.create({
              user_id: userId,
              kind: 'automation_approval',
              title: plan.title,
              body: plan.summary,
              link_href: '/crm/automation/approvals',
              meta_json: { approval_id: approvalId, execution_id: executionId },
            });
          }
        }
        await this.repo.insertStep({
          executionId,
          nodeKey: node.node_key,
          nodeType: node.node_type,
          attempt,
          status: 'waiting',
          input: node.config_json,
          output: { approval_id: approvalIds[0] ?? null, approval_ids: approvalIds },
        });
        await this.repo.markExecution(executionId, { status: 'waiting', currentNodeKey: plan.nextKey });
        return;
      }
      if (plan.kind === 'update_field') {
        if (execution.entity_type !== 'lead' || !execution.entity_id) {
          await this.failOrRetry(execution, node.node_key, node.node_type, node.config_json, attempt, 'lead_required');
          return;
        }
        const field = plan.field === 'channel' ? 'channel' : 'source';
        const updated = await this.repo.updateLeadField(execution.entity_id, field, plan.value);
        await this.repo.insertStep({
          executionId,
          nodeKey: node.node_key,
          nodeType: node.node_type,
          attempt,
          status: 'ok',
          input: { field: plan.field },
          output: { updated },
        });
        currentKey = plan.nextKey;
        await this.repo.markExecution(executionId, { currentNodeKey: currentKey });
        continue;
      }
      if (plan.kind === 'webhook') {
        const hosts = await this.repo.allowlistHosts();
        if (!webhookHostAllowed(plan.url, hosts)) {
          await this.failOrRetry(execution, node.node_key, node.node_type, node.config_json, attempt, 'webhook_host_denied');
          return;
        }
        try {
          const timeoutMs = Number(node.config_json.timeout_ms ?? 15000);
          const response = await fetch(plan.url, { method: 'POST', signal: AbortSignal.timeout(timeoutMs) });
          await this.repo.insertStep({
            executionId,
            nodeKey: node.node_key,
            nodeType: node.node_type,
            attempt,
            status: response.ok ? 'ok' : 'error',
            input: { url: plan.url },
            output: { status: response.status },
            error: response.ok ? null : `http_${response.status}`,
          });
          if (!response.ok) {
            await this.failOrRetry(execution, node.node_key, node.node_type, node.config_json, attempt, `http_${response.status}`);
            return;
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : 'webhook_failed';
          await this.failOrRetry(execution, node.node_key, node.node_type, node.config_json, attempt, message);
          return;
        }
        currentKey = plan.nextKey;
        await this.repo.markExecution(executionId, { currentNodeKey: currentKey });
        continue;
      }
      if (plan.kind === 'seo') {
        if (!this.seoNodes) {
          await this.failOrRetry(execution, node.node_key, node.node_type, node.config_json, attempt, 'seo_executor_missing');
          return;
        }
        const timeoutMs = Number(node.config_json.timeout_ms ?? 20000);
        let result;
        try {
          result = await this.seoNodes.run({
            nodeType: plan.nodeType,
            nodeKey: node.node_key,
            config: node.config_json,
            timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 20000,
            execution: {
              id: execution.id,
              customer_id: execution.customer_id,
              project_id: execution.project_id,
              client_id: execution.client_id,
              context_json: execution.context_json,
            },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'seo_node_failed';
          await this.failOrRetry(execution, node.node_key, node.node_type, node.config_json, attempt, message);
          return;
        }
        if (result.status === 'waiting_budget') {
          await this.repo.insertStep({
            executionId,
            nodeKey: node.node_key,
            nodeType: node.node_type,
            attempt,
            status: 'waiting_budget',
            input: node.config_json,
            output: result.output,
            error: result.error ?? 'waiting_budget',
          });
          await this.repo.markExecution(executionId, { status: 'waiting_budget', currentNodeKey: node.node_key, error: result.error ?? 'waiting_budget' });
          return;
        }
        if (result.status === 'provider_not_configured') {
          await this.repo.insertStep({
            executionId,
            nodeKey: node.node_key,
            nodeType: node.node_type,
            attempt,
            status: 'error',
            input: node.config_json,
            output: result.output,
            error: 'provider_not_configured',
          });
          await this.finish(executionId, 'failed', node.node_key, 'provider_not_configured');
          return;
        }
        if (result.status !== 'ok') {
          await this.failOrRetry(execution, node.node_key, node.node_type, node.config_json, attempt, result.error ?? result.status);
          return;
        }
        if (result.contextPatch) {
          execution.context_json = { ...execution.context_json, ...result.contextPatch };
          await this.repo.markExecution(executionId, { context: execution.context_json });
        }
        await this.repo.insertStep({
          executionId,
          nodeKey: node.node_key,
          nodeType: node.node_type,
          attempt,
          status: 'ok',
          input: node.config_json,
          output: result.output,
        });
        currentKey = plan.nextKey;
        await this.repo.markExecution(executionId, { currentNodeKey: currentKey, context: execution.context_json });
        continue;
      }
      await this.repo.insertStep({
        executionId,
        nodeKey: node.node_key,
        nodeType: node.node_type,
        attempt,
        status: 'ok',
        input: node.config_json,
        output: plan.output,
      });
      currentKey = plan.nextKey;
      await this.repo.markExecution(executionId, { currentNodeKey: currentKey });
    }
    await this.finish(executionId, 'succeeded', currentKey, null);
  }

  private async budgetBlock(
    execution: { id: string; customer_id: string | null; project_id: string | null },
    provider: BudgetProvider,
    costUsd: number,
    deferCost = false,
  ): Promise<Extract<ReturnType<typeof evaluateBudget>, { allow: false }> | null> {
    const rows = await this.repo.listCaps();
    const caps: BudgetCap[] = rows.map((row) => ({
      scope: String(row.scope) as BudgetCap['scope'],
      scopeId: row.scope_id == null || row.scope_id === '' ? null : String(row.scope_id),
      provider: String(row.provider) as BudgetProvider,
      dailyCapUsd: row.daily_cap_usd == null ? null : Number(row.daily_cap_usd),
      monthlyCapUsd: row.monthly_cap_usd == null ? null : Number(row.monthly_cap_usd),
      active: row.active !== false,
    }));
    const spend = {
      global: await this.repo.spend('global', null, provider),
      customer: execution.customer_id ? await this.repo.spend('customer', execution.customer_id, provider) : null,
      project: execution.project_id ? await this.repo.spend('project', execution.project_id, provider) : null,
    };
    const decision = evaluateBudget({
      provider,
      costUsd,
      customerId: execution.customer_id,
      projectId: execution.project_id,
      caps,
      spend,
    });
    if (!decision.allow) return decision;
    if (costUsd > 0 && !deferCost) {
      await this.repo.insertCost({
        executionId: execution.id,
        nodeKey: 'budget',
        provider,
        costUsd,
        customerId: execution.customer_id,
        projectId: execution.project_id,
      });
    }
    if (decision.warn) this.logger.warn(`automation budget at 80% execution=${execution.id} provider=${provider}`);
    return null;
  }

  private async failOrRetry(
    execution: EngineExecutionRow,
    nodeKey: string,
    nodeType: string,
    config: Record<string, unknown>,
    attempt: number,
    error: string,
  ): Promise<void> {
    const max = Number(config.retry_max ?? 2);
    await this.repo.insertStep({
      executionId: execution.id,
      nodeKey,
      nodeType,
      attempt,
      status: 'error',
      input: config,
      output: {},
      error,
    });
    if (attempt < (Number.isFinite(max) ? max : 2)) {
      const delay = retryDelayMs(attempt, Number(config.retry_base_ms ?? 1000)) / 1000;
      await this.repo.markExecution(execution.id, { status: 'waiting', currentNodeKey: nodeKey, error });
      await this.repo.enqueue(execution.id, delay);
      return;
    }
    await this.finish(execution.id, 'failed', nodeKey, error);
  }

  private async failureAlert(execution: EngineExecutionRow, error: string): Promise<void> {
    if (!this.links || !execution.customer_id) return;
    const siteId = execution.context_json.site_id ? String(execution.context_json.site_id) : null;
    const fingerprint = `failed|${execution.id}|${error}`;
    if (await this.links.alertExists(siteId, fingerprint)) return;
    await this.links.insertLinkedItem({
      customerId: execution.customer_id,
      clientId: execution.client_id,
      projectId: execution.project_id,
      siteId,
      proposalType: 'alert',
      workflowCode: 'WF09',
      severity: 'high',
      title: `Bước lỗi: ${translateSeoJobError(error)}`,
      summary: translateSeoJobError(error),
      payload: { detail: error, message_vi: translateSeoJobError(error), fingerprint },
      evidence: { execution_id: execution.id },
      expiresAt: null,
      kind: 'alert',
      runId: execution.id,
      executionId: execution.id,
      parentItemId: null,
      externalRef: null,
      nodeKey: 'failed',
    });
    const users = await this.repo.approverUserIds();
    for (const userId of users) {
      await this.notifications.create({
        user_id: userId,
        kind: 'seo_agent_alert',
        title: `Bước lỗi: ${translateSeoJobError(error)}`,
        body: translateSeoJobError(error),
        link_href: '/seo/agent',
        meta_json: { execution_id: execution.id },
      });
    }
  }

  private async finish(id: string, status: string, nodeKey: string | null, error: string | null): Promise<void> {
    await this.repo.markExecution(id, { status, currentNodeKey: nodeKey, error, ended: true });
    if (status !== 'failed' || !error) return;
    const execution = await this.repo.getExecution(id);
    if (execution) await this.failureAlert(execution, error);
  }
}
