import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffLeadsViewGuard } from '../leads/guards/staff-leads-view.guard';
import { StaffLeadsWriteGuard } from '../leads/guards/staff-leads-write.guard';
import { PresalesOnLeadGuard } from '../leads-funnel/guards/leads-funnel-enabled.guard';
import { LeadNotInReviewQueueGuard } from '../leads-funnel/guards/lead-not-in-review-queue.guard';
import { StaffLeadsGdkdGuard } from '../leads-funnel/guards/staff-leads-gdkd.guard';
import { StaffContractCeoApproveGuard } from '../leads-funnel/guards/staff-contract-ceo-approve.guard';
import { LeadsFunnelEnabledGuard } from '../leads-funnel/guards/leads-funnel-enabled.guard';
import { ServiceDeliveryNestGuard } from './guards/service-delivery-nest.guard';
import { LeadsContractService } from './leads-contract.service';
import { ImplPlanService } from './impl-plan.service';
import { ImplTaskService } from './impl-task.service';
import type { CreateContractBody, PatchContractBody, RejectApprovalBody, SubmitContractBody } from './contract.types';
import type { ImplPlanRowInput } from './impl-plan-version.util';
import type { Response } from 'express';

@Controller('api/v1/leads')
@UseGuards(ServiceDeliveryNestGuard, LeadsFunnelEnabledGuard)
export class LeadsContractController {
  constructor(
    private readonly contracts: LeadsContractService,
    private readonly implPlan: ImplPlanService,
    private readonly implTasks: ImplTaskService,
  ) {}

  private actor(req: Request & { staffUser?: StaffJwtPayload }): string {
    return String(req.staffUser?.email ?? req.headers['x-ptt-actor'] ?? 'staff');
  }

  private fail(err: unknown): never {
    if (err instanceof HttpException) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new HttpException({ error: msg, message: msg }, HttpStatus.BAD_REQUEST);
  }

  @Get(':id/contract/readiness')
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async readiness(@Param('id', ParseIntPipe) id: number) {
    try {
      return await this.contracts.getReadiness(id);
    } catch (err) {
      this.fail(err);
    }
  }

  @Get(':id/contract')
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  getContract(@Param('id', ParseIntPipe) id: number) {
    return this.contracts.getContractForLead(id);
  }

  @Get(':id/impl-project')
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async implProject(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      const detail = await this.contracts.getImplProject(
        id,
        req.staffUser,
        req.staffAuthVia === 'internal',
      );
      if (!detail) {
        return { project: null, current_invite: null, invite_history: [], can_accept: false, can_ceo_assign: false, leader_candidates: [] };
      }
      return detail;
    } catch (err) {
      this.fail(err);
    }
  }

  @Post(':id/impl-project/accept')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async acceptImplProject(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.contracts.acceptImplProjectLeader(
        id,
        req.staffUser,
        req.staffAuthVia === 'internal',
      );
    } catch (err) {
      this.fail(err);
    }
  }

  @Get(':id/impl-project/plan')
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async getImplPlan(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.implPlan.getPlan(id, req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Post(':id/impl-project/plan/draft')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async createImplPlanDraft(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.implPlan.createDraft(id, req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Put(':id/impl-project/plan/versions/:vid/rows')
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async updateImplPlanRows(
    @Param('id', ParseIntPipe) id: number,
    @Param('vid', ParseIntPipe) vid: number,
    @Body() body: { rows?: ImplPlanRowInput[] },
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.implPlan.updateRows(id, vid, Array.isArray(body?.rows) ? body.rows : [], req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Get(':id/impl-project/plan/library')
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async implPlanLibrary(@Param('id', ParseIntPipe) _id: number) {
    try {
      return { groups: await this.implPlan.libraryPicker() };
    } catch (err) {
      this.fail(err);
    }
  }

  @Get(':id/impl-project/plan/assignees')
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async implPlanAssignees(
    @Param('id', ParseIntPipe) _id: number,
    @Query('role_id') roleId: string,
    @Query('version_id') versionId?: string,
  ) {
    try {
      const vid = versionId ? Number(versionId) : undefined;
      return {
        candidates: await this.implPlan.assignees(_id, String(roleId ?? '').trim(), Number.isFinite(vid) ? vid : undefined),
      };
    } catch (err) {
      this.fail(err);
    }
  }

  @Get(':id/impl-project/plan/schedule-xlsx')
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async downloadImplPlanScheduleXlsx(
    @Param('id', ParseIntPipe) id: number,
    @Query('version_id') versionId: string | undefined,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
    @Res() res: Response,
  ) {
    try {
      const vid = versionId ? Number(versionId) : undefined;
      await this.implPlan.streamScheduleXlsx(id, Number.isFinite(vid) && vid! > 0 ? vid : undefined, res, req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Get(':id/impl-project/plan/proposal')
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async getImplPlanProposal(
    @Param('id', ParseIntPipe) id: number,
    @Query('version_id') versionId: string,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      const vid = Number(versionId);
      if (!Number.isFinite(vid) || vid <= 0) throw new BadRequestException('Thiếu version_id.');
      return await this.implPlan.getProposal(id, vid, undefined, req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Post(':id/impl-project/plan/proposal')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async previewImplPlanProposal(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { version_id?: number; rows?: ImplPlanRowInput[] },
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      const vid = Number(body?.version_id);
      if (!Number.isFinite(vid) || vid <= 0) throw new BadRequestException('Thiếu version_id.');
      return await this.implPlan.getProposal(
        id,
        vid,
        Array.isArray(body?.rows) ? body.rows : undefined,
        req.staffUser,
        req.staffAuthVia === 'internal',
      );
    } catch (err) {
      this.fail(err);
    }
  }

  @Post(':id/impl-project/plan/versions/:vid/apply-proposal')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async applyImplPlanProposal(
    @Param('id', ParseIntPipe) id: number,
    @Param('vid', ParseIntPipe) vid: number,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.implPlan.applyProposal(id, vid, req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Post(':id/impl-project/plan/versions/:vid/submit')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async submitImplPlan(
    @Param('id', ParseIntPipe) id: number,
    @Param('vid', ParseIntPipe) vid: number,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.implPlan.submit(id, vid, req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Post(':id/impl-project/plan/versions/:vid/approve')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffOrInternalKeyGuard, StaffContractCeoApproveGuard, PresalesOnLeadGuard)
  async approveImplPlan(
    @Param('id', ParseIntPipe) id: number,
    @Param('vid', ParseIntPipe) vid: number,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.implPlan.approve(id, vid, req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Post(':id/impl-project/plan/versions/:vid/return')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffOrInternalKeyGuard, StaffContractCeoApproveGuard, PresalesOnLeadGuard)
  async returnImplPlan(
    @Param('id', ParseIntPipe) id: number,
    @Param('vid', ParseIntPipe) vid: number,
    @Body() body: { comment?: string },
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.implPlan.returnVersion(id, vid, String(body?.comment ?? ''), req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Post(':id/impl-project/plan/versions/:vid/revise')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async reviseImplPlan(
    @Param('id', ParseIntPipe) id: number,
    @Param('vid', ParseIntPipe) vid: number,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.implPlan.revise(id, vid, req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Post(':id/impl-project/plan/change-request')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async implPlanChangeRequest(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { reason?: string },
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.implPlan.changeRequest(id, String(body?.reason ?? ''), req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Get(':id/impl-project/tasks')
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async getImplTasks(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.implTasks.listForLead(id, req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Post(':id/impl-project/tasks/activate')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async activateImplTasks(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.implTasks.activate(id, req.staffUser, req.staffAuthVia === 'internal');
    } catch (err) {
      this.fail(err);
    }
  }

  @Get(':id/impl-project/plan/versions/:vid/xlsx')
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsViewGuard, PresalesOnLeadGuard)
  async downloadImplPlanXlsx(
    @Param('id', ParseIntPipe) id: number,
    @Param('vid', ParseIntPipe) vid: number,
    @Res() res: Response,
  ) {
    try {
      await this.implPlan.streamXlsx(id, vid, res);
    } catch (err) {
      this.fail(err);
    }
  }

  @Post(':id/impl-project/assign-leader')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffOrInternalKeyGuard, StaffContractCeoApproveGuard, PresalesOnLeadGuard)
  async assignImplProjectLeader(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { staff_id?: number },
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      const staffId = Number(body?.staff_id);
      if (!Number.isFinite(staffId) || staffId <= 0) {
        throw new HttpException({ error: 'staff_id required' }, HttpStatus.BAD_REQUEST);
      }
      return await this.contracts.ceoAssignImplProjectLeader(
        id,
        staffId,
        req.staffUser,
        req.staffAuthVia === 'internal',
      );
    } catch (err) {
      this.fail(err);
    }
  }

  @Post(':id/contract')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsWriteGuard, PresalesOnLeadGuard, LeadNotInReviewQueueGuard)
  async createContract(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: CreateContractBody,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.contracts.createDraft(
        id,
        body,
        this.actor(req),
        req.staffUser,
        req.staffAuthVia === 'internal',
      );
    } catch (err) {
      this.fail(err);
    }
  }

  @Patch(':id/contract/:contractId')
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsWriteGuard, PresalesOnLeadGuard, LeadNotInReviewQueueGuard)
  async patchContract(
    @Param('id', ParseIntPipe) id: number,
    @Param('contractId', ParseIntPipe) contractId: number,
    @Body() body: PatchContractBody,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.contracts.patchContract(
        contractId,
        id,
        body,
        this.actor(req),
        req.staffUser,
        req.staffAuthVia === 'internal',
      );
    } catch (err) {
      this.fail(err);
    }
  }

  @Post(':id/contract/:contractId/submit')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsWriteGuard, PresalesOnLeadGuard, LeadNotInReviewQueueGuard)
  async submitContract(
    @Param('id', ParseIntPipe) id: number,
    @Param('contractId', ParseIntPipe) contractId: number,
    @Body() body: SubmitContractBody,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    try {
      return await this.contracts.submit(
        contractId,
        id,
        this.actor(req),
        String(body.notes ?? ''),
        req.staffUser,
        req.staffAuthVia === 'internal',
      );
    } catch (err) {
      this.fail(err);
    }
  }
}

@Controller('api/v1/contracts')
@UseGuards(ServiceDeliveryNestGuard)
export class ContractsApprovalController {
  constructor(private readonly contracts: LeadsContractService) {}

  private actor(req: Request & { staffUser?: StaffJwtPayload }): string {
    return String(req.staffUser?.email ?? req.headers['x-ptt-actor'] ?? 'staff');
  }

  private fail(err: unknown): never {
    if (err instanceof HttpException) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new HttpException({ error: msg, message: msg }, HttpStatus.BAD_REQUEST);
  }

  @Get('approvals/pending')
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsGdkdGuard)
  listPending(@Query('limit') limit?: string) {
    const lim = limit ? Number(limit) : 50;
    return this.contracts.listPendingApprovals(Number.isFinite(lim) ? lim : 50);
  }

  @Post('approvals/:id/approve')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsGdkdGuard)
  async approve(@Param('id', ParseIntPipe) id: number, @Req() req: Request & { staffUser?: StaffJwtPayload }) {
    try {
      return await this.contracts.approve(id, this.actor(req));
    } catch (err) {
      this.fail(err);
    }
  }

  @Post('approvals/:id/reject')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffOrInternalKeyGuard, StaffLeadsGdkdGuard)
  async reject(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: RejectApprovalBody,
    @Req() req: Request & { staffUser?: StaffJwtPayload },
  ) {
    try {
      return await this.contracts.reject(id, this.actor(req), String(body.decision_notes ?? ''));
    } catch (err) {
      this.fail(err);
    }
  }
}

@Controller('api/v1/agency/clients')
@UseGuards(ServiceDeliveryNestGuard, StaffOrInternalKeyGuard, StaffLeadsViewGuard)
export class AgencyContractsController {
  constructor(private readonly contracts: LeadsContractService) {}

  @Get(':clientId/contracts')
  listClientContracts(@Param('clientId') clientId: string, @Query('limit') limit?: string) {
    const lim = limit ? Number(limit) : 50;
    return this.contracts.listByClient(clientId, Number.isFinite(lim) ? lim : 50);
  }
}
