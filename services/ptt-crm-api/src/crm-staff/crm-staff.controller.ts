import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { StaffKpiViewGuard } from '../kpi/guards/staff-kpi.guard';
import { StaffOrInternalKeyGuard } from '../staff-auth/staff-or-internal-key.guard';
import {
  StaffRosterViewGuard,
  StaffRosterWriteGuard,
} from './guards/staff-roster.guard';
import { StaffImplConfigWriteGuard } from './guards/staff-impl-config-write.guard';
import { StaffWorkloadViewGuard } from './guards/staff-workload.guard';
import { CrmStaffService } from './crm-staff.service';
import {
  PatchCrmStaffBody,
  StaffCompetencyPutBody,
  StaffImportBody,
  StaffLevelsPutBody,
} from './crm-staff.types';

@Controller('api/crm/staff')
@UseGuards(StaffOrInternalKeyGuard)
export class CrmStaffController {
  constructor(private readonly crmStaff: CrmStaffService) {}

  @Get('kpi')
  @UseGuards(StaffKpiViewGuard)
  listStaffKpi(
    @Query('year') year?: string,
    @Query('month') month?: string,
    @Query('staff_id') staffId?: string,
    @Query('team') team?: string,
  ) {
    return this.crmStaff.listStaffKpi(year, month, staffId, team);
  }

  @Get('levels')
  @UseGuards(StaffRosterViewGuard)
  getLevels() {
    return this.crmStaff.getLevels();
  }

  @Put('levels')
  @UseGuards(StaffRosterWriteGuard)
  saveLevels(@Body() body: StaffLevelsPutBody) {
    return this.crmStaff.saveLevels(body);
  }

  @Get('competency')
  @UseGuards(StaffRosterViewGuard)
  getCompetency() {
    return this.crmStaff.getCompetency();
  }

  @Put('competency')
  @UseGuards(StaffRosterWriteGuard)
  saveCompetency(@Body() body: StaffCompetencyPutBody) {
    return this.crmStaff.saveCompetency(body);
  }

  @Post('import')
  @HttpCode(HttpStatus.OK)
  @UseGuards(StaffRosterWriteGuard)
  importStaff(@Body() body: StaffImportBody) {
    return this.crmStaff.importStaff(body);
  }

  @Get('quote-roles')
  @UseGuards(StaffRosterViewGuard)
  listQuoteRoles() {
    return this.crmStaff.listQuoteRoles();
  }

  @Get('impl-config')
  @UseGuards(StaffRosterViewGuard)
  getImplConfig() {
    return this.crmStaff.getImplConfig();
  }

  @Patch('impl-config')
  @UseGuards(StaffImplConfigWriteGuard)
  patchImplConfig(
    @Body()
    body: {
      standard_monthly_hours?: number;
      workload_free_max_pct?: number;
      workload_medium_max_pct?: number;
      workload_busy_max_pct?: number;
      workload_free_max_tasks?: number;
      workload_medium_max_tasks?: number;
      workload_busy_max_tasks?: number;
    },
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    const actor = String(req.staffUser?.email ?? 'staff');
    return this.crmStaff.patchImplConfig(body, actor);
  }

  @Get('workload')
  @UseGuards(StaffWorkloadViewGuard)
  listWorkload(
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
    @Query('month') month?: string,
    @Query('role_id') roleId?: string,
    @Query('status') status?: string,
  ) {
    return this.crmStaff.listWorkload(month, roleId, status, req.staffUser, req.staffAuthVia === 'internal');
  }

  @Get()
  @UseGuards(StaffRosterViewGuard)
  listStaff(@Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' }) {
    return this.crmStaff.listStaff(req.staffUser, req.staffAuthVia === 'internal');
  }

  @Get(':id/workspace')
  @UseGuards(StaffRosterViewGuard)
  workspace(@Param('id', ParseIntPipe) id: number) {
    return this.crmStaff.workspace(id);
  }

  @Get(':id/workload')
  @UseGuards(StaffWorkloadViewGuard)
  staffWorkload(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
    @Query('month') month?: string,
  ) {
    return this.crmStaff.staffWorkloadDetail(id, month, req.staffUser, req.staffAuthVia === 'internal');
  }

  @Get(':id')
  @UseGuards(StaffRosterViewGuard)
  detail(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    return this.crmStaff.detail(id, req.staffUser, req.staffAuthVia === 'internal');
  }

  @Patch(':id')
  @UseGuards(StaffRosterWriteGuard)
  patch(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: PatchCrmStaffBody,
    @Req() req: Request & { staffUser?: StaffJwtPayload; staffAuthVia?: 'internal' | 'jwt' },
  ) {
    return this.crmStaff.patch(id, body, req.staffUser, req.staffAuthVia === 'internal');
  }
}
