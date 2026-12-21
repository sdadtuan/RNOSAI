import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { Request, Response } from 'express';
import { MP_FILE_MAX_BYTES } from './marketing-plan-section-file.util';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffContractCeoApproveGuard } from '../leads-funnel/guards/staff-contract-ceo-approve.guard';
import {
  StaffMarketingPlansViewGuard,
  StaffMarketingPlansWriteGuard,
} from './guards/staff-marketing-plans.guard';
import { MarketingPlansService } from './marketing-plans.service';
import { MarketingPlanWorkspaceService } from './marketing-plan-workspace.service';
import { CreateMarketingPlanBody, PatchMarketingPlanBody } from './marketing-plans.types';
import type { MpSectionState } from './marketing-plan-sections.util';

function actorOf(
  req: Request & { staffUser?: StaffJwtPayload },
): string {
  const user = req.staffUser as (StaffJwtPayload & { email?: string; sub?: string }) | undefined;
  return String(user?.email || user?.sub || 'staff').slice(0, 120);
}

@Controller('api/crm/marketing-plans')
@UseGuards(StaffOrInternalKeyGuard, StaffMarketingPlansViewGuard)
export class MarketingPlansController {
  constructor(
    private readonly marketingPlans: MarketingPlansService,
    private readonly workspace: MarketingPlanWorkspaceService,
  ) {}

  @Get()
  list(
    @Query('fiscal_year') fiscalYear?: string,
    @Query('status') status?: string,
    @Query('q') q?: string,
    @Query('kind') kind?: string,
  ) {
    let fy: number | undefined;
    if (fiscalYear) {
      const parsed = Number(fiscalYear);
      if (Number.isFinite(parsed)) {
        fy = Math.max(1990, Math.min(2120, parsed));
      }
    }
    return this.workspace.list({ fiscalYear: fy, status, q, kind });
  }

  @Get('library-items')
  libraryItems() {
    return this.workspace.libraryItems();
  }

  /** Section 07 helper: live cross-project load per staff (planned/reserved only). */
  @Get('staff-workload')
  staffWorkload(@Query('exclude_plan_id') excludePlanId?: string) {
    const ex = Number(excludePlanId);
    return this.workspace.staffWorkload(Number.isFinite(ex) && ex > 0 ? ex : null);
  }

  @Get('for-lead/:leadId')
  async forLead(@Param('leadId', ParseIntPipe) leadId: number) {
    const { gate } = await this.workspace.gateForLead(leadId);
    return { gate };
  }

  @Get(':id/segment-refs')
  segmentRefs(@Param('id', ParseIntPipe) id: number) {
    return this.marketingPlans.segmentRefs(id);
  }

  @Get(':id')
  detail(@Param('id', ParseIntPipe) id: number) {
    return this.workspace.detailWithWorkspace(id);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(StaffMarketingPlansWriteGuard)
  create(@Body() body: CreateMarketingPlanBody) {
    return this.marketingPlans.create(body);
  }

  @Patch(':id')
  @UseGuards(StaffMarketingPlansWriteGuard)
  patch(@Param('id', ParseIntPipe) id: number, @Body() body: PatchMarketingPlanBody) {
    return this.marketingPlans.patch(id, body);
  }

  @Patch(':id/sections/:key')
  @UseGuards(StaffMarketingPlansWriteGuard)
  patchSection(
    @Param('id', ParseIntPipe) id: number,
    @Param('key') key: string,
    @Body() body: Partial<MpSectionState>,
  ) {
    return this.workspace.patchSection(id, key, body);
  }

  @Get(':id/sections/:key/attachments')
  listSectionFiles(@Param('id', ParseIntPipe) id: number, @Param('key') key: string) {
    return this.workspace.listSectionFiles(id, key);
  }

  @Post(':id/sections/:key/attachments')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(StaffMarketingPlansWriteGuard)
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: MP_FILE_MAX_BYTES },
    }),
  )
  uploadSectionFile(
    @Param('id', ParseIntPipe) id: number,
    @Param('key') key: string,
    @UploadedFile() file: Express.Multer.File,
    @Req() req: Request & { staffUser?: StaffJwtPayload },
  ) {
    return this.workspace.uploadSectionFile(id, key, file, actorOf(req));
  }

  @Get(':id/attachments/:fileId/download')
  async downloadSectionFile(
    @Param('id', ParseIntPipe) id: number,
    @Param('fileId', ParseIntPipe) fileId: number,
    @Res() res: Response,
  ) {
    await this.workspace.streamSectionFile(id, fileId, res);
  }

  @Delete(':id/attachments/:fileId')
  @UseGuards(StaffMarketingPlansWriteGuard)
  deleteSectionFile(
    @Param('id', ParseIntPipe) id: number,
    @Param('fileId', ParseIntPipe) fileId: number,
    @Req() req: Request & { staffUser?: StaffJwtPayload },
  ) {
    return this.workspace.deleteSectionFile(id, fileId, actorOf(req));
  }

  @Post(':id/submit-ceo')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffMarketingPlansWriteGuard)
  submitCeo(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { notes?: string },
    @Req() req: Request & { staffUser?: StaffJwtPayload },
  ) {
    return this.workspace.submitToCeo(id, actorOf(req), body?.notes);
  }

  @Post(':id/ceo-approve')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffContractCeoApproveGuard)
  ceoApprove(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { notes?: string },
    @Req() req: Request & { staffUser?: StaffJwtPayload },
  ) {
    return this.workspace.ceoApprove(id, actorOf(req), body?.notes);
  }

  @Post(':id/ceo-return')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffContractCeoApproveGuard)
  ceoReturn(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { notes?: string; decision_notes?: string },
    @Req() req: Request & { staffUser?: StaffJwtPayload },
  ) {
    return this.workspace.ceoReturn(id, actorOf(req), String(body?.notes ?? body?.decision_notes ?? ''));
  }
}
