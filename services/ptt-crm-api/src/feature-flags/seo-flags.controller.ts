import { Body, Controller, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { StaffOnlyGuard } from '../meta-agent/staff-only.guard';
import type { StaffJwtPayload } from '../staff-auth/staff-jwt.util';
import { SeoFlagsService, SeoFlagWriteBody } from './seo-flags.service';

type StaffRequest = Request & { staffUser?: StaffJwtPayload };

@Controller('api/v1/feature-flags/seo')
@UseGuards(StaffOnlyGuard)
export class SeoFlagsController {
  constructor(private readonly flags: SeoFlagsService) {}

  @Get('effective')
  effective(@Req() req: StaffRequest) {
    return this.flags.effective(req.staffUser);
  }

  @Get('audit')
  audit(@Req() req: StaffRequest, @Query('flag') flag?: string) {
    return this.flags.audit(req.staffUser, flag || undefined);
  }

  @Get()
  list(@Req() req: StaffRequest) {
    return this.flags.list(req.staffUser);
  }

  @Post('enable-all')
  enableAll(@Req() req: StaffRequest, @Body() body: SeoFlagWriteBody) {
    return this.flags.enableAll(req.staffUser, body ?? {});
  }

  @Put(':name')
  write(@Req() req: StaffRequest, @Param('name') name: string, @Body() body: SeoFlagWriteBody) {
    return this.flags.write(req.staffUser, name, body ?? {});
  }
}
