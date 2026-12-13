import { Body, Controller, Get, Headers, Param, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { StaffAuthService } from '../staff-auth/staff-auth.service';
import { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { StaffClientScopeService } from '../staff-client-scope/staff-client-scope.service';
import { isAutomationApprover } from '../automation-engine/automation-approver.util';
import { StaffAutomationApproverGuard } from '../automation-engine/guards/staff-automation-approver.guard';
import { AutomationWorkflowsService } from './automation-workflows.service';
import {
  CreateWorkflowBody,
  SimulateWorkflowBody,
  UpdateWorkflowBody,
  UpsertWorkflowNodeBody,
} from './automation-workflows.types';
import {
  StaffAutomationConfigureGuard,
  StaffAutomationSimulateGuard,
  StaffAutomationViewGuard,
} from './guards/staff-automation-workflows.guard';

@Controller('api/v1/automation-workflows')
@UseGuards(StaffOrInternalKeyGuard)
export class AutomationWorkflowsController {
  constructor(
    private readonly workflows: AutomationWorkflowsService,
    private readonly clientScope: StaffClientScopeService,
    private readonly staffAuth: StaffAuthService,
  ) {}

  private async clientFilter(req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' }) {
    const scope = await this.clientScope.resolveForRequest(req);
    return scope.restricted ? scope.allowedClientIds : null;
  }

  /** Unscoped drafts stay on the list for approvers and for staff who are not client-scoped. */
  private async includeUnscopedDrafts(req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' }) {
    const scope = await this.clientScope.resolveForRequest(req);
    if (!scope.restricted) return true;
    if (!req.staffUser || req.staffAuthVia === 'internal') return false;
    const me = await this.staffAuth.me(req.staffUser);
    return isAutomationApprover(me.position_code);
  }

  @Get()
  @UseGuards(StaffAutomationViewGuard)
  async list(
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Headers('x-request-id') requestId?: string,
    @Headers('x-correlation-id') correlationId?: string,
  ) {
    return this.workflows.list(
      limit ? Number(limit) : undefined,
      offset ? Number(offset) : undefined,
      correlationId?.trim() || requestId?.trim(),
      await this.clientFilter(req),
      await this.includeUnscopedDrafts(req),
    );
  }

  @Get(':id')
  @UseGuards(StaffAutomationViewGuard)
  async getById(
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
    @Param('id') id: string,
    @Headers('x-request-id') requestId?: string,
    @Headers('x-correlation-id') correlationId?: string,
  ) {
    return this.workflows.getById(id, correlationId?.trim() || requestId?.trim(), await this.clientFilter(req));
  }

  @Post()
  @UseGuards(StaffAutomationConfigureGuard)
  create(
    @Body() body: CreateWorkflowBody,
    @Headers('x-request-id') requestId?: string,
    @Headers('x-correlation-id') correlationId?: string,
  ) {
    return this.workflows.create(body, null, correlationId?.trim() || requestId?.trim());
  }

  @Patch(':id')
  @UseGuards(StaffAutomationConfigureGuard)
  update(
    @Param('id') id: string,
    @Body() body: UpdateWorkflowBody,
    @Headers('x-request-id') requestId?: string,
    @Headers('x-correlation-id') correlationId?: string,
  ) {
    return this.workflows.update(id, body, correlationId?.trim() || requestId?.trim());
  }

  @Put(':id/nodes')
  @UseGuards(StaffAutomationConfigureGuard)
  replaceNodes(
    @Param('id') id: string,
    @Body() body: { nodes?: UpsertWorkflowNodeBody[] },
    @Headers('x-request-id') requestId?: string,
    @Headers('x-correlation-id') correlationId?: string,
  ) {
    return this.workflows.replaceNodes(id, body.nodes ?? [], correlationId?.trim() || requestId?.trim());
  }

  @Post(':id/activate')
  @UseGuards(StaffAutomationApproverGuard)
  activate(
    @Param('id') id: string,
    @Headers('x-request-id') requestId?: string,
    @Headers('x-correlation-id') correlationId?: string,
  ) {
    return this.workflows.activate(id, correlationId?.trim() || requestId?.trim());
  }

  @Post(':id/deactivate')
  @UseGuards(StaffAutomationConfigureGuard)
  deactivate(
    @Param('id') id: string,
    @Headers('x-request-id') requestId?: string,
    @Headers('x-correlation-id') correlationId?: string,
  ) {
    return this.workflows.deactivate(id, correlationId?.trim() || requestId?.trim());
  }

  /** RNOS-15 — dry-run simulate; does not mutate ai_scores or production entities. */
  @Post(':id/simulate')
  @UseGuards(StaffAutomationSimulateGuard)
  async simulate(
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
    @Param('id') id: string,
    @Body() body: SimulateWorkflowBody,
    @Headers('x-request-id') requestId?: string,
    @Headers('x-correlation-id') correlationId?: string,
  ) {
    return this.workflows.simulate(
      id,
      body,
      correlationId?.trim() || requestId?.trim(),
      await this.clientFilter(req),
    );
  }
}
