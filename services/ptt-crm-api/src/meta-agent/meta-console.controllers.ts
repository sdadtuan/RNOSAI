import { Body, Controller, Delete, Get, Param, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { StaffUser } from '../staff-auth/staff-jwt.guard';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { AuditFullService } from './audit-full.service';
import { PreflightService } from './preflight.service';
import { SettingsService } from './settings.service';
import { StaffOnlyGuard } from './staff-only.guard';

type Staff = StaffJwtPayload | undefined;

/**
 * C20 routes. Staff session only (no internal key, no query token). Caps, tenant and client scope come
 * from the server; the body never carries an actor, a tenant or a role.
 */
@Controller('api/v1/meta-agent/settings')
@UseGuards(StaffOnlyGuard)
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Get()
  overview(@StaffUser() staff: Staff) {
    return this.settings.overview(staff);
  }

  @Get('autonomy')
  autonomy(@StaffUser() staff: Staff) {
    return this.settings.listAutonomy(staff);
  }

  @Post('autonomy')
  setAutonomy(@StaffUser() staff: Staff, @Body() body: { client_id?: string; ad_account_id?: string; level?: string }) {
    return this.settings.setAutonomy(staff, body ?? {});
  }

  @Get('playbooks')
  playbooks(@StaffUser() staff: Staff) {
    return this.settings.listPlaybooks(staff);
  }

  @Put('playbooks')
  setPlaybook(
    @StaffUser() staff: Staff,
    @Body() body: { client_id?: string; playbook_code?: string; enabled?: unknown; max_level?: string },
  ) {
    return this.settings.setPlaybook(staff, body ?? {});
  }

  @Get('pins')
  pins(@StaffUser() staff: Staff) {
    return this.settings.listPins(staff);
  }

  @Post('pins')
  addPin(@StaffUser() staff: Staff, @Body() body: { client_id?: string; object_id?: string; until_at?: string | null }) {
    return this.settings.addPin(staff, body ?? {});
  }

  @Delete('pins/:id')
  endPin(@StaffUser() staff: Staff, @Param('id') id: string) {
    return this.settings.endPin(staff, id);
  }

  @Get('params')
  params(@StaffUser() staff: Staff) {
    return this.settings.listParams(staff);
  }

  @Get('roles')
  roles(@StaffUser() staff: Staff) {
    return this.settings.listRoles(staff);
  }

  @Get('llm')
  llm(@StaffUser() staff: Staff) {
    return this.settings.llm(staff);
  }
}

@Controller('api/v1/meta-agent/preflight')
@UseGuards(StaffOnlyGuard)
export class PreflightController {
  constructor(private readonly preflight: PreflightService) {}

  @Get()
  overview(@StaffUser() staff: Staff, @Query('client_id') clientId?: string, @Query('verdict') verdict?: string) {
    return this.preflight.overview(staff, { client_id: clientId, verdict });
  }
}

@Controller('api/v1/meta-agent/audit-full')
@UseGuards(StaffOnlyGuard)
export class AuditFullController {
  constructor(private readonly audit: AuditFullService) {}

  @Get()
  findings(@StaffUser() staff: Staff, @Query('severity') severity?: string, @Query('code') code?: string) {
    return this.audit.findings(staff, { severity, code });
  }

  @Get('pdf')
  async pdf(
    @StaffUser() staff: Staff,
    @Res() res: Response,
    @Query('severity') severity?: string,
    @Query('code') code?: string,
  ) {
    const out = await this.audit.pdf(staff, { severity, code });
    if ('error' in out) {
      res.status(200).json({ ok: false, error: out.error });
      return;
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(out.buffer);
  }
}
